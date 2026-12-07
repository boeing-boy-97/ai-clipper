# Python processing worker — includes ffmpeg, ffprobe, fonts for burned-in captions,
# and yt-dlp[default,deno] (with JS runtime for authorized YouTube downloads).
FROM python:3.11-slim

ARG INSTALL_LOCAL_WHISPER=false
ARG INSTALL_FACE_TRACKING=false

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg fonts-dejavu-core curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    TEMP_STORAGE_PATH=/tmp/ai-clipper

COPY requirements.txt requirements-local.txt requirements-vision.txt ./
RUN pip install --no-cache-dir -r requirements.txt \
    && if [ "$INSTALL_LOCAL_WHISPER" = "true" ]; then \
         pip install --no-cache-dir -r requirements-local.txt; \
       fi \
    && if [ "$INSTALL_FACE_TRACKING" = "true" ]; then \
         pip install --no-cache-dir -r requirements-vision.txt; \
       fi

COPY app ./app
COPY pyproject.toml ./

# Fail image build immediately if media binaries or core Python deps are broken.
RUN ffmpeg -version | head -n 1 \
    && ffprobe -version | head -n 1 \
    && deno --version | head -n 1 \
    && python -c "import yt_dlp, yt_dlp_ejs, httpx, tenacity, cryptography, boto3, redis; print('yt-dlp', yt_dlp.version.__version__)"

RUN mkdir -p /tmp/ai-clipper && useradd -m worker && chown -R worker /tmp/ai-clipper
USER worker

# Verifies the worker poll loop touched its local heartbeat file within the last 120s.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD python -c "import os, sys, time; p = os.path.join(os.getenv('TEMP_STORAGE_PATH', '/tmp/ai-clipper'), 'worker.heartbeat'); sys.exit(0 if os.path.exists(p) and time.time() - os.path.getmtime(p) < 120 else 1)"

CMD ["python", "-m", "app.main"]
