FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    GARMIN_TOKENSTORE=/data/.garminconnect \
    GARMIN_UPLOAD_DB=/data/uploads.sqlite3

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY bridge.py bootstrap_auth.py ./
RUN useradd --create-home --uid 10001 app && mkdir -p /data && chown -R app:app /app /data
USER app

EXPOSE 8788
CMD ["uvicorn", "bridge:app", "--host", "0.0.0.0", "--port", "8788"]
