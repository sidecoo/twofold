# Twofold ASP (compiled production JS). Build context: the twofold/ directory.
#   docker build -f services/asp/Dockerfile -t twofold-asp .
FROM node:24-slim AS builder
WORKDIR /build
COPY services/asp/package.json services/asp/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY services/asp/tsconfig.json services/asp/tsconfig.build.json ./
COPY services/asp/src ./src
RUN npm run build

FROM node:24-slim
WORKDIR /app
COPY services/asp/package.json services/asp/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=builder /build/dist ./dist
# Deployment record (public addresses only) is mounted to /config/deployment.json.
ENV NODE_ENV=production DATA_DIR=/data ASP_HOST=0.0.0.0 ASP_PORT=8702 TRUST_PROXY=1 \
    NODE_OPTIONS=--max-old-space-size=160
USER node
EXPOSE 8702
CMD ["node", "dist/main.js"]
