# Twofold ASP. Build context: the twofold/ directory (the image holds the ASP only).
#   docker build -f services/asp/Dockerfile -t twofold-asp .
FROM node:24-slim
WORKDIR /app
COPY services/asp/package.json services/asp/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm install --no-save tsx@4.20.3
COPY services/asp/src ./src
COPY services/asp/tsconfig.json ./
# Deployment record (public addresses only) is mounted or copied to /config/deployment.json.
ENV NODE_ENV=production DATA_DIR=/data ASP_HOST=0.0.0.0 ASP_PORT=8702 TRUST_PROXY=1 \
    NODE_OPTIONS=--max-old-space-size=160
USER node
EXPOSE 8702
CMD ["./node_modules/.bin/tsx", "src/main.ts"]
