# 构建上下文为仓库根目录：docker build -f server/Dockerfile .
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY server/tsconfig.json ./
COPY server/scripts ./scripts
COPY server/src ./src
COPY server/test ./test
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production
# WAA 解释器需要真实浏览器能力（isSecureContext、crypto.subtle、canvas 等），由无头 Chromium 承载。
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV HOST=0.0.0.0
ENV PORT=18080
ENV DATA_DIR=/data
ENV PLAYGROUND_SITE_KEY_FILE=/app/assets/playground-site-key.txt
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist/src ./dist/src
COPY shared/config/playground-site-key.txt /app/assets/playground-site-key.txt
RUN npx playwright install --with-deps chromium \
  && rm -rf /var/lib/apt/lists/* /root/.cache/ms-playwright
RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 18080
CMD ["node", "dist/src/index.js"]
