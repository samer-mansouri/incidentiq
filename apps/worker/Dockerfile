FROM node:22-alpine AS builder

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/worker/package.json apps/worker/tsconfig.json apps/worker/tsconfig.build.json ./apps/worker/
COPY packages/contracts ./packages/contracts

RUN pnpm --filter @incidentiq/worker install --no-frozen-lockfile

COPY apps/worker/src ./apps/worker/src

RUN pnpm --filter @incidentiq/worker build

FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV WORKER_PORT=4050

RUN addgroup -S appgroup && adduser -S appuser -G appgroup

COPY --from=builder /app/apps/worker/package.json ./apps/worker/package.json
COPY --from=builder /app/apps/worker/dist ./apps/worker/dist
COPY --from=builder /app/apps/worker/node_modules ./apps/worker/node_modules
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/contracts ./packages/contracts
COPY simulation ./simulation

USER appuser

WORKDIR /app/apps/worker

EXPOSE 4050

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4050/health || exit 1

CMD ["node", "dist/main.js"]
