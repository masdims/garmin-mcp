from __future__ import annotations

import hmac
import os
import re
import sqlite3
import threading
from contextlib import contextmanager
from datetime import date
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from garminconnect import Garmin
from garminconnect.workout import (
    CustomHeartRateTarget,
    RunningWorkout,
    WorkoutSegment,
    create_cooldown_step,
    create_distance_interval_step,
    create_interval_step,
    create_recovery_step,
    create_repeat_group,
    create_targeted_interval_step,
    create_targeted_distance_interval_step,
    create_warmup_step,
)

APP_VERSION = "0.1.0"
TOKEN = os.environ.get("GARMIN_BRIDGE_TOKEN", "")
TOKENSTORE = Path(os.environ.get("GARMIN_TOKENSTORE", "/data/.garminconnect"))
DB_PATH = Path(os.environ.get("GARMIN_UPLOAD_DB", "/data/uploads.sqlite3"))
GARMIN_REGION_CN = os.environ.get("GARMIN_REGION", "global").lower() == "cn"

app = FastAPI(title="Garmin RunLab Upload Bridge", version=APP_VERSION)
_garmin: Garmin | None = None
_garmin_lock = threading.Lock()
_garmin_api_lock = threading.Lock()
_db_lock = threading.Lock()


class SessionUpload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sessionId: str = Field(min_length=1, max_length=160)
    date: date
    type: str = Field(min_length=1, max_length=64)
    distanceKm: float | None = Field(default=None, gt=0, le=200)
    durationMinutes: float | None = Field(default=None, gt=0, le=600)
    targetHr: str | None = Field(default=None, max_length=160)
    notes: str | None = Field(default=None, max_length=1000)
    workoutDetail: str | None = Field(default=None, max_length=2000)


def _db() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DB_PATH, timeout=20)
    connection.row_factory = sqlite3.Row
    connection.execute(
        """
        CREATE TABLE IF NOT EXISTS uploads (
            session_id TEXT PRIMARY KEY,
            workout_id TEXT,
            scheduled_id TEXT,
            status TEXT NOT NULL,
            message TEXT,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    connection.commit()
    return connection

@contextmanager
def _connection():
    connection = _db()
    try:
        yield connection
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def _authorize(authorization: str | None) -> None:
    if not TOKEN:
        raise HTTPException(status_code=503, detail="GARMIN_BRIDGE_TOKEN is not configured.")
    supplied = authorization or ""
    expected = "Bearer " + TOKEN
    if not hmac.compare_digest(supplied, expected):
        raise HTTPException(status_code=401, detail="Unauthorized.")


def _client() -> Garmin:
    global _garmin
    with _garmin_lock:
        if _garmin is None:
            client = Garmin(is_cn=GARMIN_REGION_CN)
            try:
                client.login(str(TOKENSTORE))
            except Exception as exc:
                raise HTTPException(
                    status_code=503,
                    detail="Garmin token store is unavailable or expired. Run bootstrap_auth.py again on the bridge host.",
                ) from exc
            _garmin = client
        return _garmin


def _hr_target(value: str | None) -> CustomHeartRateTarget | None:
    if not value:
        return None
    match = re.search(r"(\d{2,3})\s*[-–]\s*(\d{2,3})\s*bpm", value, re.IGNORECASE)
    if not match:
        return None
    low, high = int(match.group(1)), int(match.group(2))
    if low < 70 or high > 240 or low > high:
        return None
    return CustomHeartRateTarget(lower_limit=float(low), upper_limit=float(high))


def _quality_steps(detail: str, target: CustomHeartRateTarget | None) -> tuple[list[Any], int] | None:
    """Translate only unambiguous timed-repeat descriptions; never guess rep counts."""
    text = detail or ""
    warm = re.search(r"warm\s*up\s+(\d+)\s*min", text, re.IGNORECASE)
    repeat = re.search(r"(\d+)\s*[×x]\s*(\d+)\s*min", text, re.IGNORECASE)
    recovery = re.search(r"(?:with|and)\s+(\d+)\s*min\s+easy\s+jog", text, re.IGNORECASE)
    cool = re.search(r"cool\s*down\s+(\d+)\s*min", text, re.IGNORECASE)

    if not (warm and repeat and recovery and cool):
        return None

    warm_minutes = int(warm.group(1))
    repetitions = int(repeat.group(1))
    work_minutes = int(repeat.group(2))
    recovery_minutes = int(recovery.group(1))
    cool_minutes = int(cool.group(1))
    if not (1 <= repetitions <= 20 and 1 <= work_minutes <= 90 and 1 <= recovery_minutes <= 30):
        return None

    if target:
        work_step = create_targeted_interval_step(
            duration_seconds=work_minutes * 60,
            step_order=1,
            target=target,
        )
    else:
        work_step = create_interval_step(
            duration_seconds=work_minutes * 60,
            step_order=1,
        )
    repeat_group = create_repeat_group(
        iterations=repetitions,
        workout_steps=[
            work_step,
            create_recovery_step(
                duration_seconds=recovery_minutes * 60,
                step_order=2,
            ),
        ],
        step_order=2,
    )
    return [
        create_warmup_step(duration_seconds=warm_minutes * 60, step_order=1),
        repeat_group,
        create_cooldown_step(duration_seconds=cool_minutes * 60, step_order=3),
    ], warm_minutes * 60 + repetitions * (work_minutes + recovery_minutes) * 60 + cool_minutes * 60


def _build_workout(session: SessionUpload) -> RunningWorkout:
    session_type = session.type.lower()
    detail = session.workoutDetail or session.notes or ""
    target = _hr_target(session.targetHr)

    # Rest, strength and race-day entries are not running workouts. Strength
    # needs a real exercise list; race day is an event, not a guided workout.
    if any(word in session_type for word in ("strength", "rest", "race day", "cross-training")):
        raise HTTPException(
            status_code=422,
            detail={
                "status": "unsupported",
                "code": "not_a_running_workout",
                "message": "This session is not a running workout. Rest, strength and race-day entries are not uploaded by the running bridge.",
            },
        )

    # Structured quality sessions are accepted only when warm-up, exact repeat
    # count, timed recovery and cool-down can all be read safely from RunLab.
    quality_name = any(word in session_type for word in ("tempo", "interval", "threshold", "fartlek", "marathon steady", "tune-up"))
    if quality_name:
        translated = _quality_steps(detail, target)
        if translated is None:
            raise HTTPException(
                status_code=422,
                detail={
                    "status": "unsupported",
                    "code": "ambiguous_workout_structure",
                    "message": "The workout contains a variable rep count, distance recovery, strides or an unspecified recovery. It was not uploaded to avoid changing the prescribed session.",
                },
            )
        steps, estimated_seconds = translated
    else:
        if "hill" in session_type or "stride" in detail.lower():
            raise HTTPException(
                status_code=422,
                detail={
                    "status": "unsupported",
                    "code": "ambiguous_workout_structure",
                    "message": "Hill reps or stride details need a more explicit step definition before they can be uploaded safely.",
                },
            )
        if session.distanceKm:
            main = (
                create_targeted_distance_interval_step(
                    distance_meters=session.distanceKm * 1000,
                    step_order=1,
                    target=target,
                )
                if target
                else create_distance_interval_step(
                    distance_meters=session.distanceKm * 1000,
                    step_order=1,
                )
            )
            estimated_seconds = int(session.distanceKm * 360)
        elif session.durationMinutes:
            main = (
                create_targeted_interval_step(
                    duration_seconds=session.durationMinutes * 60,
                    step_order=1,
                    target=target,
                )
                if target
                else create_interval_step(
                    duration_seconds=session.durationMinutes * 60,
                    step_order=1,
                )
            )
            estimated_seconds = int(session.durationMinutes * 60)
        else:
            raise HTTPException(
                status_code=422,
                detail={
                    "status": "unsupported",
                    "code": "missing_workout_measure",
                    "message": "This running session has no distance or duration to build a Garmin workout.",
                },
            )
        steps = [main]

    workout_name = (session.type + " · " + session.date.isoformat())[:50]
    description = " | ".join(part for part in [detail, session.notes, session.targetHr] if part)
    workout = RunningWorkout(
        workoutName=workout_name,
        estimatedDurationInSecs=int(session.durationMinutes * 60) if session.durationMinutes else estimated_seconds,
        description=description[:1000] if description else None,
        workoutSegments=[
            WorkoutSegment(
                segmentOrder=1,
                sportType={"sportTypeId": 1, "sportTypeKey": "running", "displayOrder": 1},
                workoutSteps=steps,
            )
        ],
    )
    return workout


def _existing_upload(session_id: str) -> dict[str, Any] | None:
    with _db_lock, _connection() as connection:
        row = connection.execute(
            "SELECT session_id, workout_id, scheduled_id, status, message FROM uploads WHERE session_id = ?",
            (session_id,),
        ).fetchone()
        return dict(row) if row else None


@app.get("/health")
def health(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    _authorize(authorization)
    return {
        "status": "ok",
        "version": APP_VERSION,
        "tokenStorePresent": (TOKENSTORE / "garmin_tokens.json").exists(),
    }


@app.post("/v1/upload-session")
def upload_session(
    request: SessionUpload,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    _authorize(authorization)
    session_id = request.sessionId
    workout = _build_workout(request)

    with _db_lock, _connection() as connection:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute(
            "SELECT session_id, workout_id, scheduled_id, status, message FROM uploads WHERE session_id = ?",
            (session_id,),
        ).fetchone()
        if row and row["status"] == "scheduled":
            return {
                "status": "scheduled",
                "sessionId": session_id,
                "workoutId": row["workout_id"],
                "scheduledWorkoutId": row["scheduled_id"],
                "scheduledDate": request.date.isoformat(),
                "alreadyUploaded": True,
            }
        if row and row["status"] in ("uploading", "needs_review"):
            raise HTTPException(
                status_code=409,
                detail={
                    "status": "needs_review",
                    "code": "upload_may_have_been_interrupted",
                    "message": "A previous upload attempt was interrupted. Check Garmin Connect before retrying to avoid duplicate workouts.",
                },
            )
        if row and row["workout_id"]:
            workout_id = row["workout_id"]
            connection.execute(
                "UPDATE uploads SET status = 'scheduling', message = NULL, updated_at = CURRENT_TIMESTAMP WHERE session_id = ?",
                (session_id,),
            )
            connection.commit()
        else:
            connection.execute(
                "INSERT OR REPLACE INTO uploads(session_id, workout_id, scheduled_id, status, message, updated_at) VALUES (?, NULL, NULL, 'uploading', NULL, CURRENT_TIMESTAMP)",
                (session_id,),
            )
            connection.commit()
            workout_id = None

    try:
        client = _client()
    except HTTPException as exc:
        with _db_lock, _connection() as connection:
            connection.execute(
                "UPDATE uploads SET status = 'failed', message = ?, updated_at = CURRENT_TIMESTAMP WHERE session_id = ?",
                (str(exc.detail)[:500], session_id),
            )
        raise

    if not workout_id:
        try:
            with _garmin_api_lock:
                result = client.upload_running_workout(workout)
            workout_id = str((result or {}).get("workoutId") or "")
            if not workout_id:
                raise RuntimeError("Garmin did not return a workoutId.")
            with _db_lock, _connection() as connection:
                connection.execute(
                    "UPDATE uploads SET workout_id = ?, status = 'uploaded', updated_at = CURRENT_TIMESTAMP WHERE session_id = ?",
                    (workout_id, session_id),
                )
        except Exception as exc:
            with _db_lock, _connection() as connection:
                connection.execute(
                    "UPDATE uploads SET status = 'needs_review', message = ?, updated_at = CURRENT_TIMESTAMP WHERE session_id = ?",
                    (str(exc)[:500], session_id),
                )
            raise HTTPException(
                status_code=502,
                detail={
                    "status": "needs_review",
                    "code": "garmin_upload_uncertain",
                    "message": "Garmin did not confirm the workout upload. Check Garmin Connect before attempting another upload.",
                },
            ) from exc

    try:
        with _garmin_api_lock:
            result = client.schedule_workout(workout_id, request.date.isoformat())
        scheduled_id = str(result.get("scheduledWorkoutId") or result.get("scheduleId") or "") if isinstance(result, dict) else ""
        with _db_lock, _connection() as connection:
            connection.execute(
                "UPDATE uploads SET scheduled_id = ?, status = 'scheduled', message = NULL, updated_at = CURRENT_TIMESTAMP WHERE session_id = ?",
                (scheduled_id or None, session_id),
            )
        return {
            "status": "scheduled",
            "sessionId": session_id,
            "workoutId": workout_id,
            "scheduledWorkoutId": scheduled_id or None,
            "scheduledDate": request.date.isoformat(),
            "alreadyUploaded": False,
        }
    except Exception as exc:
        with _db_lock, _connection() as connection:
            connection.execute(
                "UPDATE uploads SET status = 'uploaded_not_scheduled', message = ?, updated_at = CURRENT_TIMESTAMP WHERE session_id = ?",
                (str(exc)[:500], session_id),
            )
        raise HTTPException(
            status_code=502,
            detail={
                "status": "uploaded_not_scheduled",
                "code": "schedule_failed",
                "workoutId": workout_id,
                "message": "The workout was uploaded to Garmin, but scheduling it on the calendar failed. Retry this session to schedule the existing workout without creating another copy.",
            },
        ) from exc
