FROM node:22-alpine

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY simulation/shared/package.json simulation/shared/tsconfig.json ./simulation/shared/
COPY simulation/shared/src ./simulation/shared/src
COPY simulation/controller/package.json simulation/controller/tsconfig.json ./simulation/controller/
COPY simulation/controller/src ./simulation/controller/src

RUN pnpm install --filter @incidentiq/sim-controller... --no-frozen-lockfile \
  && pnpm --filter @incidentiq/sim-shared build \
  && pnpm --filter @incidentiq/sim-controller build \
  && chown -R node:node /app

USER node
ENV NODE_ENV=production
ENV PORT=4200
EXPOSE 4200
CMD ["node", "simulation/controller/dist/index.js"]
