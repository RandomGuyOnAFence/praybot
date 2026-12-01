FROM node:22-bookworm-slim

# ffmpeg decodes the audio; the build tools let @discordjs/opus compile if no prebuilt binary fits
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg make g++ python3 build-essential \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev

COPY bot.js prayer.ogg ./

ENV NODE_ENV=production
CMD ["node", "bot.js"]
