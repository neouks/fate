FROM node:22.23.5-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/* && corepack enable
WORKDIR /work
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY patches ./patches
COPY apps/server/package.json ./apps/server/package.json
COPY apps/server/scripts ./apps/server/scripts
RUN pnpm install --frozen-lockfile --prod --node-linker=hoisted --filter @series/server...
COPY apps/server/dist ./apps/server/dist
COPY apps/server/pi-web ./apps/server/pi-web
RUN cd apps/server/pi-web && npm ci --omit=dev --no-audit --no-fund
COPY web/out ./web/out
COPY LICENSE ./LICENSE
COPY skills ./skills
COPY packaging/native ./packaging/native
ARG TARGETARCH
RUN python3 packaging/native/executable.py --source /work --output /release \
      --target linux-$(if [ "$TARGETARCH" = amd64 ]; then echo x64; else echo "$TARGETARCH"; fi) --runtime /usr/local \
    && PATH=/nonexistent /release/fate --check-runtime
