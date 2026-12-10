# JavaScript and static pages are platform-independent; compile on the build host.
FROM --platform=$BUILDPLATFORM node:22-alpine AS build

RUN apk add --no-cache python3 make g++ && corepack enable
WORKDIR /repo

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY patches ./patches
COPY apps/server/package.json ./apps/server/package.json
COPY apps/server/scripts ./apps/server/scripts
RUN pnpm install --frozen-lockfile --filter @fate/server...

COPY apps/server/src ./apps/server/src
COPY apps/server/tsconfig.json ./apps/server/tsconfig.json
COPY CHANGELOG.md ./
COPY web/package.json web/package-lock.json ./web/
RUN pnpm --dir apps/server build

COPY web/package.json web/package-lock.json ./web/
RUN cd web && npm ci --no-audit --no-fund
COPY web/src ./web/src
COPY web/public ./web/public
COPY web/media ./web/media
COPY web/scripts ./web/scripts
COPY packaging/local ./packaging/local
COPY web/next.config.mjs web/next-env.d.ts web/tsconfig.json web/postcss.config.mjs ./web/
RUN cd web && NEXT_TELEMETRY_DISABLED=1 npm run build:static

# Install native modules for the requested runtime architecture, never copy host modules.
FROM node:22-alpine AS runtime-deps
RUN apk add --no-cache python3 make g++ && corepack enable
WORKDIR /repo
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY patches ./patches
COPY apps/server/package.json ./apps/server/package.json
COPY apps/server/scripts ./apps/server/scripts
RUN pnpm install --frozen-lockfile --filter @fate/server...

FROM node:22-alpine
RUN apk add --no-cache bash curl ripgrep fd vim jq nmap
WORKDIR /app/data
ENV NODE_ENV=production \
    FATE_STATIC_DIR=/app/web-dist \
    FATE_SKILL_DIR=/app/skills
COPY --from=runtime-deps /repo/node_modules /app/node_modules
COPY --from=build /repo/apps/server/dist /app/apps/server/dist
COPY --from=runtime-deps /repo/apps/server/node_modules /app/apps/server/node_modules
COPY --from=build /repo/apps/server/package.json /app/apps/server/package.json
COPY --from=build /repo/web/out /app/web-dist
EXPOSE 8787
CMD ["node", "/app/apps/server/dist/index.js", "-addr", "0.0.0.0:8787", "-proxy", "127.0.0.1:8788", "-data", "/app/data"]
