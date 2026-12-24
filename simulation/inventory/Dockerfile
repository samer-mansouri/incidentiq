FROM node:22-alpine

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY simulation/shared/package.json simulation/shared/tsconfig.json ./simulation/shared/
COPY simulation/shared/src ./simulation/shared/src
COPY simulation/inventory/package.json simulation/inventory/tsconfig.json ./simulation/inventory/
COPY simulation/inventory/src ./simulation/inventory/src

RUN pnpm install --filter @incidentiq/sim-inventory... --no-frozen-lockfile \
  && pnpm --filter @incidentiq/sim-shared build \
  && pnpm --filter @incidentiq/sim-inventory build \
  && chown -R node:node /app

USER node
ENV NODE_ENV=production
ENV PORT=4102
EXPOSE 4102
CMD ["node", "simulation/inventory/dist/index.js"]
