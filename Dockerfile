# Production dependencies are pure JS. Cross-platform builds need no emulation.
ARG NODE_IMAGE=node:24.18.0-bookworm-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS dependencies
WORKDIR /app
COPY --chmod=644 package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && mkdir -m 700 /app/data

FROM ${NODE_IMAGE}
LABEL org.opencontainers.image.source="https://github.com/508-dev/postbox"
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=dependencies --chown=1000:1000 /app/data /data
COPY --chmod=644 *.mjs package.json ./
COPY --chmod=755 public/ ./public/
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3080 POSTBOX_DATA=/data POSTBOX_REQUIRE_POSTGRES=1
USER node
EXPOSE 3080
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "cli.mjs", "serve"]
