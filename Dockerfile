FROM node:26.15.1-bookworm-slim AS build

WORKDIR /app
# Native SQLite builds need this fallback toolchain; it stays out of runtime.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
# better-auth names vitest as an optional peer, so the prune keeps the test
# tools. The server does not use them.
RUN npm run build && npm prune --omit=dev \
    && rm -rf node_modules/vitest node_modules/@vitest node_modules/vite \
        node_modules/esbuild node_modules/@esbuild \
        node_modules/rolldown node_modules/@rolldown \
        node_modules/.bin

FROM node:26.15.1-bookworm-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app
RUN install -d -m 0700 -o node -g node /data
COPY --from=build --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
USER node
VOLUME ["/data"]
EXPOSE 3000
CMD ["node", "dist/http.js"]
