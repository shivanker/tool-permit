# The tool-permit server, with the web app built in.
#
#   docker build -f deploy/Dockerfile -t tool-permit:local .
#
# Built from the repository's root. Stages:
#   deps         the server's production dependencies
#   web          builds web/ into public/
#   fake-google  test only: the fake of Google's servers, for scripts/e2e.sh
#   (last)       the image that runs: node src/node.ts, as a user that is not root
#
# The image holds no secret and no .env file (see .dockerignore): the keys come
# from Docker secrets or mounted files at run time (deploy/compose.yaml).

# node:24-slim, pinned by digest (the multi-platform index). Update both
# FROM lines together.
ARG NODE_IMAGE=node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: no package may run code at install (AGENTS.md).
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund && npm cache clean --force

FROM ${NODE_IMAGE} AS web
WORKDIR /build
COPY web/package.json web/package-lock.json web/
RUN npm --prefix web ci --ignore-scripts --no-audit --no-fund
COPY web/ web/
# The same build as `npm run build:web`: type-check, then write ../public.
RUN npm --prefix web run build -- --outDir ../public --emptyOutDir

FROM ${NODE_IMAGE} AS fake-google
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY package.json ./
COPY test/fake-google test/fake-google
USER node
CMD ["node", "test/fake-google/main.ts"]

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY package.json ./
COPY src src
COPY migrations migrations
COPY deploy/healthcheck.js deploy/healthcheck.js
COPY --from=web /build/public public
# The files belong to root and cannot be changed by the user that runs them.
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 CMD ["node", "deploy/healthcheck.js"]
CMD ["node", "src/node.ts"]
