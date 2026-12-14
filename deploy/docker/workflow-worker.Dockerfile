ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-alpine AS builder
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
COPY tsconfig.base.json ./
COPY packages ./packages
RUN npm ci --no-audit --no-fund
RUN npm run build:backend && npm prune --omit=dev

FROM node:${NODE_VERSION}-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production TZ=Asia/Shanghai
RUN apk add --no-cache tini && addgroup -S eap && adduser -S eap -G eap
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/package.json ./package.json
RUN mkdir -p /app/data && chown -R eap:eap /app/data
USER eap
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "packages/workflow-worker/dist/main.js"]
