# Python processing worker — NEEDS ffmpeg + ffprobe + fonts for burned-in captions.
FROM python:3.11-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg fonts-dejavu-core curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    TEMP_STORAGE_PATH=/tmp/ai-clipper

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app
COPY pyproject.toml ./

RUN mkdir -p /tmp/ai-clipper && useradd -m worker && chown -R worker /tmp/ai-clipper
USER worker

CMD ["python", "-m", "app.main"]
