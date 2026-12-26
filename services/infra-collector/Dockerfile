FROM node:22-alpine AS builder

WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY services/infra-collector/package.json services/infra-collector/tsconfig.json ./services/infra-collector/
COPY services/infra-collector/src ./services/infra-collector/src

RUN pnpm --filter @incidentiq/infra-collector install --frozen-lockfile \
  && pnpm --filter @incidentiq/infra-collector build

FROM node:22-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV COLLECTOR_PORT=4330

RUN addgroup -S appgroup && adduser -S appuser -G appgroup

COPY --from=builder /app/services/infra-collector/package.json ./services/infra-collector/package.json
COPY --from=builder /app/services/infra-collector/dist ./services/infra-collector/dist

USER appuser
WORKDIR /app/services/infra-collector

EXPOSE 4330

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4330/health || exit 1

CMD ["node", "dist/index.js"]
