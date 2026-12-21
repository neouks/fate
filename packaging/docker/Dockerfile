# JavaScript and static pages are platform-independent; compile on the build host.
FROM --platform=$BUILDPLATFORM node:22-alpine3.22 AS build

RUN apk add --no-cache python3 make g++ && corepack enable
WORKDIR /repo

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY patches ./patches
COPY apps/server/package.json ./apps/server/package.json
COPY apps/server/scripts/prepare-pty.mjs ./apps/server/scripts/prepare-pty.mjs
RUN npm_config_build_from_source=true npm_config_nodedir=/usr/local pnpm install --frozen-lockfile --filter @fate/server...

COPY apps/server/scripts ./apps/server/scripts
COPY apps/server/src ./apps/server/src
COPY apps/server/tsconfig.json ./apps/server/tsconfig.json
COPY CHANGELOG.md ./
COPY web/package.json web/package-lock.json ./web/
RUN pnpm --dir apps/server build

# Build the frontend independently: backend edits must not reinstall or rebuild it.
FROM --platform=$BUILDPLATFORM node:22-alpine3.22 AS web-build
WORKDIR /repo
COPY web/package.json web/package-lock.json ./web/
RUN cd web && npm ci --no-audit --no-fund
COPY web/src ./web/src
COPY web/public ./web/public
COPY web/media ./web/media
COPY web/scripts ./web/scripts
COPY packaging/local/workspace.mjs packaging/local/dependency-cache.mjs ./packaging/local/
COPY web/next.config.mjs web/tsconfig.json web/postcss.config.mjs ./web/
RUN cd web && NEXT_TELEMETRY_DISABLED=1 npm run build:static

# Install native modules for the requested runtime architecture, never copy host modules.
FROM node:22-alpine3.22 AS runtime-deps
RUN apk add --no-cache python3 make g++ && corepack enable
WORKDIR /repo
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY patches ./patches
COPY apps/server/package.json ./apps/server/package.json
COPY apps/server/scripts/prepare-pty.mjs ./apps/server/scripts/prepare-pty.mjs
RUN npm_config_build_from_source=true npm_config_nodedir=/usr/local pnpm install --prod --frozen-lockfile --filter @fate/server...

FROM node:22-alpine3.22 AS browser-deps
WORKDIR /opt/fate-browser
COPY packaging/docker/browser/package.json packaging/docker/browser/package-lock.json ./
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 PUPPETEER_SKIP_DOWNLOAD=true npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22-alpine3.22 AS node-runtime

# One image contains the official PostgreSQL runtime and Fate. Both use the same musl release.
FROM postgres:16-alpine3.22
LABEL org.opencontainers.image.source="https://github.com/neouks/fate"
LABEL io.fate.database-start-marker="1"
RUN apk add --no-cache bash curl ripgrep fd vim jq nmap libstdc++ tini python3 py3-pip chromium font-noto font-noto-cjk \
    && mkdir -p /app/data /data
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
WORKDIR /app/data
ENV NODE_ENV=production \
    FATE_DEPLOYMENT=docker \
    PYTHONUTF8=1 \
    FATE_PYTHON_EXECUTABLE=/usr/bin/python3 \
    FATE_STATIC_DIR=/app/web-dist \
    FATE_BUNDLE_DIR=/app/bundle \
    PATH=/opt/fate-browser/node_modules/.bin:$PATH \
    NODE_PATH=/opt/fate-browser/node_modules \
    CHROMIUM=/usr/bin/chromium \
    PLAYWRIGHT_MCP_EXECUTABLE_PATH=/usr/bin/chromium \
    PLAYWRIGHT_MCP_HEADLESS=true \
    PLAYWRIGHT_MCP_SANDBOX=false \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PUPPETEER_SKIP_DOWNLOAD=true
COPY --from=runtime-deps /repo/node_modules /app/node_modules
COPY --from=build /repo/apps/server/dist /app/apps/server/dist
COPY --from=runtime-deps /repo/apps/server/node_modules /app/apps/server/node_modules
COPY --from=build /repo/apps/server/package.json /app/apps/server/package.json
COPY --from=web-build /repo/web/out /app/web-dist
COPY --from=browser-deps /opt/fate-browser /opt/fate-browser
RUN ln -s /opt/fate-browser/node_modules/.bin/playwright-cli /usr/local/bin/playwright-cli
COPY packaging/docker/bundle /app/bundle
COPY THIRD_PARTY_NOTICES.md /app/THIRD_PARTY_NOTICES.md
COPY web/LICENSE /app/licenses/web-LICENSE
COPY skills /app/bundled-skills
COPY packaging/docker/entrypoint.mjs /app/entrypoint.mjs
VOLUME ["/data"]
EXPOSE 8787
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=10s --timeout=5s --start-period=180s --retries=6 \
    CMD node -e "fetch('http://127.0.0.1:8787/api/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/sbin/tini", "--", "node", "/app/entrypoint.mjs"]
