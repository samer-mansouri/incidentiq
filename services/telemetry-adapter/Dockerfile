FROM node:22-alpine AS builder

WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY services/telemetry-adapter/package.json services/telemetry-adapter/tsconfig.json ./services/telemetry-adapter/
COPY services/telemetry-adapter/src ./services/telemetry-adapter/src

RUN pnpm --filter @incidentiq/telemetry-adapter install --no-frozen-lockfile \
  && pnpm --filter @incidentiq/telemetry-adapter build

FROM node:22-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV TELEMETRY_ADAPTER_PORT=4319

RUN addgroup -S appgroup && adduser -S appuser -G appgroup

COPY --from=builder /app/services/telemetry-adapter/package.json ./services/telemetry-adapter/package.json
COPY --from=builder /app/services/telemetry-adapter/dist ./services/telemetry-adapter/dist

USER appuser
WORKDIR /app/services/telemetry-adapter

EXPOSE 4319

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4319/health || exit 1

CMD ["node", "dist/index.js"]
