# syntax=docker/dockerfile:1

FROM node:22-alpine AS base
WORKDIR /app

FROM base AS deps
WORKDIR /app/apps/web
COPY apps/web/package.json ./
RUN npm install --no-audit --no-fund

FROM base AS builder
WORKDIR /app/apps/web
ARG NEXT_PUBLIC_API_URL=http://127.0.0.1:4000/api/v1
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL}
ARG NEXT_PUBLIC_SIMULATOR_URL=http://127.0.0.1:4200
ENV NEXT_PUBLIC_SIMULATOR_URL=${NEXT_PUBLIC_SIMULATOR_URL}
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/apps/web/node_modules ./node_modules
COPY tsconfig.base.json /app/tsconfig.base.json
COPY packages/config /app/packages/config
COPY apps/web ./
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

RUN addgroup -S nextjs -g 1001 && adduser -S nextjs -u 1001 -G nextjs

COPY --from=builder --chown=nextjs:nextjs /app/apps/web/.next/standalone ./
COPY --from=builder --chown=nextjs:nextjs /app/apps/web/.next/static ./.next/static

USER nextjs
EXPOSE 3000

CMD ["node", "server.js"]
