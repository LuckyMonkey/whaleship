FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json ./
RUN npm install --no-audit --no-fund
COPY vite.config.ts tsconfig.json ./
COPY web/tsconfig.json ./web/tsconfig.json
COPY web ./web
RUN npm run build \
  && node -e "require('node:fs').writeFileSync('web/dist/BUILD', require('./package.json').version)" \
  && npx purr-server build --linux --release --out /tmp/whaleship-server \
  && server_bin="$(find /tmp/whaleship-server -maxdepth 1 -type f -name '*-server' -print -quit)" \
  && test -n "$server_bin" \
  && install -m 0755 "$server_bin" /app/cheetah-server

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data WEB_ROOT=/app/web
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && mkdir -p /data
COPY server.js names.js og.js ./
COPY og ./og
COPY --from=build --chown=node:node /app/web/dist ./web
COPY --from=build --chown=node:node /app/cheetah-server ./cheetah-server
USER node
EXPOSE 8080 7777/tcp 7777/udp
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]