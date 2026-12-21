# Secondary deployment method (the main one is the VPS with systemd, see deploy/setup.md). See deploy/docker.md.
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production DASHBOARD_HOST=0.0.0.0 DASHBOARD_PORT=3000
# pg_dump 17 (backups, must match the Supabase server); curl: failure alert webhook; util-linux (flock) is in the base image
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates tini postgresql-common \
    && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
    && apt-get install -y --no-install-recommends postgresql-client-17 \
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
