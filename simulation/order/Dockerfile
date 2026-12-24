FROM node:22-alpine

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY simulation/shared/package.json simulation/shared/tsconfig.json ./simulation/shared/
COPY simulation/shared/src ./simulation/shared/src
COPY simulation/order/package.json simulation/order/tsconfig.json ./simulation/order/
COPY simulation/order/src ./simulation/order/src

RUN pnpm install --filter @incidentiq/sim-order... --no-frozen-lockfile \
  && pnpm --filter @incidentiq/sim-shared build \
  && pnpm --filter @incidentiq/sim-order build \
  && chown -R node:node /app

USER node
ENV NODE_ENV=production
ENV PORT=4104
EXPOSE 4104
CMD ["node", "simulation/order/dist/index.js"]
