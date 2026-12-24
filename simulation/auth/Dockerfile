FROM node:22-alpine

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY simulation/shared/package.json simulation/shared/tsconfig.json ./simulation/shared/
COPY simulation/shared/src ./simulation/shared/src
COPY simulation/auth/package.json simulation/auth/tsconfig.json ./simulation/auth/
COPY simulation/auth/src ./simulation/auth/src

RUN pnpm install --filter @incidentiq/sim-auth... --no-frozen-lockfile \
  && pnpm --filter @incidentiq/sim-shared build \
  && pnpm --filter @incidentiq/sim-auth build \
  && chown -R node:node /app

USER node
ENV NODE_ENV=production
ENV PORT=4101
EXPOSE 4101
CMD ["node", "simulation/auth/dist/index.js"]
