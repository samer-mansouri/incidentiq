FROM node:22-alpine

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY simulation/shared/package.json simulation/shared/tsconfig.json ./simulation/shared/
COPY simulation/shared/src ./simulation/shared/src
COPY simulation/payment/package.json simulation/payment/tsconfig.json ./simulation/payment/
COPY simulation/payment/src ./simulation/payment/src

RUN pnpm install --filter @incidentiq/sim-payment... --no-frozen-lockfile \
  && pnpm --filter @incidentiq/sim-shared build \
  && pnpm --filter @incidentiq/sim-payment build \
  && chown -R node:node /app

USER node
ENV NODE_ENV=production
ENV PORT=4103
EXPOSE 4103
CMD ["node", "simulation/payment/dist/index.js"]
