# syntax=docker/dockerfile:1.7
# OpenClaw gateway image with the OneBot channel plugin baked in (M-362 PoC).
#
# - Base: the official OpenClaw image pinned by digest. 2026.11.11 on purpose: 2026.11.12
#   has openclaw/openclaw#208686 (sessions stuck in AsyncWorkScopeClosedError after a
#   scheduled job), which would hit the PoC's scheduled-task acceptance item.
# - The plugin lives in the image (/opt/openclaw-plugins/openclaw-onebot, root-owned,
#   read-only), not on the state volume, so it works with readOnlyRootFilesystem and
#   uid 1000 from the official k8s manifests. Load it with
#   plugins.load.paths: ["/opt/openclaw-plugins/openclaw-onebot"].
# - node_modules/openclaw links to the host package (/app) so the plugin uses the
#   gateway's own Plugin SDK instead of a second copy.
ARG OPENCLAW_IMAGE=ghcr.io/openclaw/openclaw:2026.11.11-slim@sha256:e95d5738f09fb8b84f3be0d2622325d4cbf8ff6bfbb0ff5b737bb3a6bb969fa6
ARG NODE_BUILD_IMAGE=docker.io/library/node:24.22.1-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea

FROM ${NODE_BUILD_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund --loglevel=error
COPY tsconfig.json index.ts setup-entry.ts openclaw.plugin.json LICENSE ./
COPY src ./src
RUN npx tsc -p tsconfig.json \
 && mkdir -p /out/openclaw-onebot \
 && cp -R dist package.json package-lock.json openclaw.plugin.json LICENSE /out/openclaw-onebot/ \
 && test -f /out/openclaw-onebot/dist/index.js \
 && cd /out/openclaw-onebot \
 && npm ci --omit=dev --omit=peer --ignore-scripts --no-audit --no-fund --loglevel=error \
 && rm -f package-lock.json

FROM ${OPENCLAW_IMAGE}
USER root
COPY --from=build --chown=root:root /out/openclaw-onebot /opt/openclaw-plugins/openclaw-onebot
RUN test -f /app/package.json \
 && ln -sfn /app /opt/openclaw-plugins/openclaw-onebot/node_modules/openclaw \
 && chmod -R u=rwX,go=rX /opt/openclaw-plugins
USER node
LABEL org.opencontainers.image.title="openclaw-onebot" \
      org.opencontainers.image.description="OpenClaw 2026.11.11 + OneBot v11 channel plugin (private fork of xucheng/openclaw-onebot, M-362 PoC)" \
      org.opencontainers.image.licenses="MIT"
