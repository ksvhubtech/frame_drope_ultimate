FROM node:22-bookworm-slim

ENV NODE_ENV=production
ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates \
       curl \
       ffmpeg \
       python3 \
       python3-venv \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

RUN python3 -m venv /opt/venv
COPY requirements-instagram.txt ./
RUN /opt/venv/bin/pip install --no-cache-dir -r requirements-instagram.txt

ENV PATH="/opt/venv/bin:${PATH}"

COPY . .

EXPOSE 8080

CMD ["npm", "start"]
