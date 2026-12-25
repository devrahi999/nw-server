# Portable Node 26 image for the NearWave push server (Render / Railway / Fly.io / Coolify / VPS).
FROM node:26-alpine

WORKDIR /app

# Install production dependencies only.
COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY . .

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

# Run as the unprivileged user that ships with the official Node image.
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1 || exit 1

CMD ["node", "bin/standalone.js"]
