FROM node:22-alpine

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY simulation/shared/package.json simulation/shared/tsconfig.json ./simulation/shared/
COPY simulation/shared/src ./simulation/shared/src
COPY simulation/gateway/package.json simulation/gateway/tsconfig.json ./simulation/gateway/
COPY simulation/gateway/src ./simulation/gateway/src

RUN pnpm install --filter @incidentiq/sim-gateway... --no-frozen-lockfile \
  && pnpm --filter @incidentiq/sim-shared build \
  && pnpm --filter @incidentiq/sim-gateway build \
  && chown -R node:node /app

USER node
ENV NODE_ENV=production
ENV PORT=4100
EXPOSE 4100
CMD ["node", "simulation/gateway/dist/index.js"]
