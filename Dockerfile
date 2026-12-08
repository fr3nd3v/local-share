FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY . .
RUN --mount=type=secret,id=localshare_build_ca --mount=type=cache,target=/pnpm-store \
    if [ -f /run/secrets/localshare_build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/localshare_build_ca; fi; \
    npm install --global pnpm@11.25.0 && \
    export npm_config_store_dir=/pnpm-store && \
    pnpm install --frozen-lockfile && \
    pnpm build && pnpm prune --prod

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8443 DATA_DIR=/data TLS_ENABLED=true
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/scripts/health.mjs ./scripts/health.mjs
RUN mkdir /data && chown node:node /data && chmod 700 /data
USER node
VOLUME ["/data"]
EXPOSE 8443
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node","scripts/health.mjs"]
CMD ["node","--enable-source-maps","dist/apps/server/src/index.js"]
