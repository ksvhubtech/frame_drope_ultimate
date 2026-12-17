FROM node:22-bookworm-slim

ENV NODE_ENV=production
ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates \
       curl \
       ffmpeg \
       git \
       python3 \
       python3-venv \
    && rm -rf /var/lib/apt/lists/*

# Install a private, loopback-only YouTube Proof-of-Origin token provider.
# Keep the provider and Python plugin on the same release.
RUN git clone --depth 1 --branch 2.0.2 https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /opt/bgutil-ytdlp-pot-provider \
    && cd /opt/bgutil-ytdlp-pot-provider/server \
    && npm ci --include=dev \
    && npx tsc

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

RUN python3 -m venv /opt/venv
COPY requirements-instagram.txt ./
RUN /opt/venv/bin/pip install --no-cache-dir -r requirements-instagram.txt

ENV PATH="/opt/venv/bin:${PATH}"

COPY . .

RUN node --check server.js \
    && node --check railway-start.js \
    && node --check app.js \
    && node --check video-export.js \
    && node --check preview-input.js \
    && node --check media-preview.js \
    && node --check editor-drafts.js \
    && node --check server.test.js \
    && python3 -m py_compile youtube_download.py instagram_download.py download_progress.py \
    && ffmpeg -version >/dev/null

EXPOSE 8080

CMD ["node", "railway-start.js"]
