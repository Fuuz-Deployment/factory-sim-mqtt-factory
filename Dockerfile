# The simulator's image. Build context is the repo root:   docker build -t plant-sim-mqtt-factory .
# (docker compose up --build does this; the release workflow builds it for amd64 and arm64.)

# build on the runner's own platform: the output is plain JS (prebuilt native addons ship for every arch), and
# running npm under QEMU for arm64 crashes with "Illegal instruction"
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 # effect ships its TypeScript sources, type declarations, source maps and AI docs (about 55 of its 90 MB);
 # only dist/*.js runs. Its LICENSE and THIRD_PARTY_NOTICES stay.
 && rm -rf node_modules/effect/src node_modules/effect/ai-docs \
 && find node_modules/effect/dist \( -name '*.d.ts' -o -name '*.d.ts.map' -o -name '*.js.map' \) -delete

FROM node:22-alpine
# the release this image belongs to (the release workflow passes it); the page header shows it
ARG SIM_VERSION=
ENV SIM_VERSION=${SIM_VERSION}
ENV NODE_ENV=production \
    UI_PORT=8080 \
    STATE_FILE=/data/config.json \
    BROKER_URL=mqtt://mqtt-broker:1883
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
# only what runs: never the broker config or any TLS keys under mosquitto/
COPY package.json ./
COPY src ./src
COPY presets ./presets
COPY proto ./proto
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
# 8080 = config UI + control API. The factory is an MQTT client: it listens on no protocol port.
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1
CMD ["node", "src/main.ts"]
