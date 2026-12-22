import { z } from "zod";
import { date, type ToolContext, READ_ONLY } from "../context";
import { error, jsonResult } from "../result";

type UploadBridgeEnv = {
  GARMIN_UPLOAD_BRIDGE_URL?: string;
  GARMIN_UPLOAD_BRIDGE_TOKEN?: string;
  GARMIN_UPLOAD_SCOPE_GRANTED?: boolean;
};

const uploadInput = z.object({
  sessionId: z.string().trim().min(1).max(160).describe("Stable RunLab session ID; used for duplicate protection."),
  date: date("Date this workout should appear on the Garmin Connect calendar"),
  type: z.string().trim().min(1).max(64),
  distanceKm: z.number().positive().max(200).nullable().optional(),
  durationMinutes: z.number().positive().max(600).nullable().optional(),
  targetHr: z.string().max(160).optional(),
  notes: z.string().max(1000).optional(),
  workoutDetail: z.string().max(2000).optional(),
});

function bridgeConfigured(env: UploadBridgeEnv): boolean {
  return Boolean(env.GARMIN_UPLOAD_BRIDGE_URL && env.GARMIN_UPLOAD_BRIDGE_TOKEN);
}

function bridgeUrl(env: UploadBridgeEnv, path: string): URL {
  const base = env.GARMIN_UPLOAD_BRIDGE_URL;
  if (!base) throw new Error("Upload bridge URL is not configured.");
  return new URL(path, base.endsWith("/") ? base : base + "/");
}

async function bridgeRequest(
  env: UploadBridgeEnv,
  path: string,
  method: "GET" | "POST",
  body?: unknown,
): Promise<{ response: Response; payload: Record<string, unknown> }> {
  const token = env.GARMIN_UPLOAD_BRIDGE_TOKEN;
  if (!token) throw new Error("Upload bridge token is not configured.");
  const response = await fetch(bridgeUrl(env, path), {
    method,
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(45_000),
  });
  const raw = await response.text();
  let payload: Record<string, unknown> = {};
  try {
    payload = raw ? JSON.parse(raw) as Record<string, unknown> : {};
  } catch {
    payload = { message: raw.slice(0, 500) };
  }
  return { response, payload };
}

/** Register bridge status and explicit Garmin workout write tools. */
export function registerWorkoutTools(server: ToolContext["server"], env: UploadBridgeEnv) {
  server.registerTool(
    "runlab_training_upload_status",
    {
      title: "Check RunLab Garmin upload bridge",
      description: "Check whether the optional self-hosted Garmin workout upload bridge is configured and reachable. Does not change Garmin data.",
      inputSchema: z.object({}),
      annotations: { title: "Training upload bridge status", ...READ_ONLY },
    },
    async () => {
      if (!bridgeConfigured(env)) {
        return jsonResult({
          configured: false,
          authorized: Boolean(env.GARMIN_UPLOAD_SCOPE_GRANTED),
          reachable: false,
          message: "The upload bridge is not configured. Deploy garmin-upload-bridge, expose it through a trusted HTTPS tunnel, then set GARMIN_UPLOAD_BRIDGE_URL and GARMIN_UPLOAD_BRIDGE_TOKEN on this Worker.",
        });
      }
      if (!env.GARMIN_UPLOAD_SCOPE_GRANTED) {
        return jsonResult({
          configured: true,
          authorized: false,
          reachable: false,
          message: "Workout-write permission has not been granted. Disconnect Garmin in RunLab, reconnect, and approve the garmin:workouts:write scope.",
        });
      }
      try {
        const { response, payload } = await bridgeRequest(env, "health", "GET");
        if (!response.ok) {
          return jsonResult({
            configured: true,
            reachable: false,
            message: "The upload bridge health check returned HTTP " + response.status + ". Check the tunnel and bridge logs.",
          });
        }
        return jsonResult({
          configured: true,
          reachable: true,
          tokenStorePresent: Boolean(payload.tokenStorePresent),
          version: payload.version || null,
          message: payload.tokenStorePresent
            ? "Upload bridge is ready."
            : "The bridge is reachable, but Garmin authentication is not initialized. Run bootstrap_auth.py on the bridge host.",
        });
      } catch (cause) {
        return jsonResult({
          configured: true,
          reachable: false,
          message: "The upload bridge could not be reached: " + (cause instanceof Error ? cause.message : String(cause)),
        });
      }
    },
  );

  server.registerTool(
    "runlab_upload_training_session",
    {
      title: "Upload and schedule RunLab running session",
      description: "Create a structured running workout in Garmin Connect and schedule it for the supplied date. Uses the optional unofficial self-hosted bridge, not Garmin's read-only Personal API. Idempotent by sessionId. Does not claim the workout has synced to a watch.",
      inputSchema: uploadInput,
      annotations: {
        title: "Upload running session to Garmin",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      if (!bridgeConfigured(env)) {
        return jsonResult({
          status: "not_configured",
          message: "The Garmin upload bridge is not configured on this Worker.",
        });
      }
      if (!env.GARMIN_UPLOAD_SCOPE_GRANTED) {
        return jsonResult({
          status: "permission_required",
          message: "Reconnect Garmin in RunLab and approve the garmin:workouts:write scope before uploading workouts.",
        });
      }
      try {
        const { response, payload } = await bridgeRequest(env, "v1/upload-session", "POST", input);
        if (response.ok) return jsonResult(payload);
        const detail = payload.detail;
        if (detail && typeof detail === "object") return jsonResult(detail);
        if (response.status === 422 || response.status === 409) {
          return jsonResult({
            status: "needs_review",
            message: String(payload.detail || payload.message || "Garmin upload requires review."),
          });
        }
        return error("Garmin upload bridge returned HTTP " + response.status + ": " + String(payload.detail || payload.message || "No details returned."));
      } catch (cause) {
        return error("Garmin upload bridge request failed: " + (cause instanceof Error ? cause.message : String(cause)));
      }
    },
  );
}
