FROM node:20-alpine

# Install ffmpeg + python3 (needed by yt-dlp) + curl
RUN apk add --no-cache ffmpeg python3 curl

# Install yt-dlp
RUN curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
    -o /usr/local/bin/yt-dlp && chmod a+rx /usr/local/bin/yt-dlp

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

# Persistent dirs (mount a Railway volume at /app/data and /app/playlists)
RUN mkdir -p temp data playlists

EXPOSE 3000
CMD ["node", "server.js"]
