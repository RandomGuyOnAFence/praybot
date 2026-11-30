FROM python:3.12-slim

# ffmpeg decodes the audio, libopus0 lets discord.py encode it for voice
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg libopus0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY bot.py prayer.ogg ./

ENV PYTHONUNBUFFERED=1
CMD ["python", "bot.py"]
