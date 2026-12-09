# syntax=docker/dockerfile:1

# ---- Build: compila el frontend (Vite) i empaqueta server.ts a dist/server.cjs ----
FROM node:22-bookworm-slim AS build
WORKDIR /app
# better-sqlite3 v13 porta binaris precompilats per a linux x64 i arm64: no cal compilar res
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

# ---- Runtime ----
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    NAS_PHOTOS_DIR=/data/fotos \
    NAS_SCAN_INTERVAL_MIN=0 \
    NAS_MIN_FILE_AGE_SEC=120
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# .data conté la base de dades SQLite i les miniatures: ha de ser un volum persistent
RUN mkdir -p /app/.data/thumbnails /data/fotos && chown -R node:node /app/.data
USER node
VOLUME ["/app/.data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.cjs"]
