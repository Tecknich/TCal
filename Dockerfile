# TCal: the server, the web app and the Claude (MCP) endpoint in one image.
#   docker compose up -d        (see docs/self-hosting.md)

# ---- build ---------------------------------------------------------------
# The full image has python3, make and g++ for native modules (better-sqlite3).
FROM node:22-bookworm AS build
WORKDIR /src

COPY server/package.json server/package-lock.json server/
RUN cd server && npm ci --no-audit --no-fund
COPY web/package.json web/package-lock.json web/
RUN cd web && npm ci --no-audit --no-fund

COPY server server
COPY web web
RUN cd server && npm run build
RUN cd web && npm run build
# Runtime dependencies only, built against the same Node as the final image.
RUN cd server && npm prune --omit=dev --no-audit --no-fund

# ---- run -----------------------------------------------------------------
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    TCAL_HOST=0.0.0.0 \
    TCAL_PORT=3000 \
    TCAL_DB=/data/tcal.db \
    TCAL_BACKUP_DIR=/data/backups \
    TCAL_WEB_DIR=/app/web
WORKDIR /app/server
COPY --from=build /src/server/package.json ./
COPY --from=build /src/server/node_modules ./node_modules
COPY --from=build /src/server/dist ./dist
COPY --from=build /src/web/dist /app/web
COPY docker/tcal /usr/local/bin/tcal
RUN mkdir -p /data && chown node:node /data && chmod 755 /usr/local/bin/tcal
USER node
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.TCAL_PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/main.js"]
