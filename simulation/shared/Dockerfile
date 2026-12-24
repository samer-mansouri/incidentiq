FROM node:22-alpine

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY simulation/shared/package.json simulation/shared/tsconfig.json ./simulation/shared/
COPY simulation/shared/src ./simulation/shared/src

RUN pnpm install --filter @incidentiq/sim-shared --no-frozen-lockfile \
  && pnpm --filter @incidentiq/sim-shared build \
  && chown -R node:node /app

USER node
CMD ["node", "--version"]
