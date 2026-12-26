# Production-ready backend image for Tomato Live (Node 20 Alpine, non-root)
FROM node:20-alpine

WORKDIR /app

# Install production dependencies reproducibly from lockfile
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy only required runtime application files (never .env, tests, or dev artifacts)
COPY --chown=node:node src ./src
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node scripts ./scripts

ENV NODE_ENV=production \
    PORT=5001

# Run as built-in unprivileged user
USER node

EXPOSE 5001

HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=5 \
  CMD wget -qO- http://127.0.0.1:5001/health | grep -q '"status":"ok"' || exit 1

CMD ["node", "src/server.js"]
