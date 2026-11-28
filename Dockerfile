# One image per app. Build context is sims/ (the app needs core/ and the built ui/):
#   docker build -f apps/mqtt-factory/Dockerfile -t plant-sim/mqtt-factory:0.1.0 .
# The compose file does this for you.

FROM node:22-alpine AS build
WORKDIR /sims
COPY . .
RUN npm ci --no-audit --no-fund \
 && npm run build -w @plant-sim/sim-ui \
 && npm prune --omit=dev --no-audit --no-fund

FROM node:22-alpine
ENV NODE_ENV=production \
    UI_PORT=8080 \
    PROTOCOL_PORT=7000 \
    STATE_FILE=/data/config.json
WORKDIR /sims
COPY --from=build /sims/package.json ./
COPY --from=build /sims/node_modules ./node_modules
COPY --from=build /sims/core ./core
COPY --from=build /sims/ui/dist ./ui/dist
COPY --from=build /sims/apps/mqtt-factory ./apps/mqtt-factory
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
# 8080 = config UI + control API; 7000 = the template protocol (a real app exposes its native port)
EXPOSE 8080 7000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1
CMD ["node", "apps/mqtt-factory/src/main.mjs"]
