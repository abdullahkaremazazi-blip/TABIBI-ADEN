FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8000 DATABASE_PATH=/app/data/tabibi.db
COPY package.json ./
COPY server.js index.html ./
COPY lib ./lib
COPY scripts ./scripts
COPY assets ./assets
RUN mkdir -p data/uploads backups && chown -R node:node /app
USER node
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8000/api/health >/dev/null 2>&1 || exit 1
CMD ["node", "server.js"]
