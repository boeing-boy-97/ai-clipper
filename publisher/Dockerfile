# Social publishing worker — no ffmpeg needed, but it must share the encryption key
# with the API so it can decrypt OAuth tokens.
FROM python:3.11-slim

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 TEMP_STORAGE_PATH=/tmp/ai-clipper-publisher

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app
COPY pyproject.toml ./

RUN mkdir -p /tmp/ai-clipper-publisher && useradd -m publisher && chown -R publisher /tmp/ai-clipper-publisher
USER publisher

CMD ["python", "-m", "app.main"]
