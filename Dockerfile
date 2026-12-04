# Secondary deployment method (the main one is the VPS with systemd, see deploy/setup.md). See deploy/docker.md.
# Build stage: installs production dependencies (better-sqlite3 is a native module; the toolchain is only needed if no prebuilt binary matches).
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production DASHBOARD_HOST=0.0.0.0 DASHBOARD_PORT=3000
# sqlite3: online backups; curl: failure alert webhook; util-linux (flock) is already in the base image
RUN apt-get update && apt-get install -y --no-install-recommends sqlite3 curl ca-certificates tini \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY sync ./sync
COPY dashboard ./dashboard
COPY deploy/sync-run.sh deploy/backup-state.sh deploy/cleanup-data.sh ./deploy/
COPY sync-*.js ./
# data/ is a bind mount in docker-compose.yml (state, logs, uploads, tracked exclusions); the baked copy only makes the image runnable on its own
COPY data/exclusions.json ./data/exclusions.json
RUN chmod +x deploy/*.sh && mkdir -p data && chown -R node:node /app
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD node -e "fetch('http://127.0.0.1:'+process.env.DASHBOARD_PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dashboard/server.js"]
