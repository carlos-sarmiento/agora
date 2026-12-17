# Agora host — multi-stage build.
# Base image uses a FLOATING tag (node:alpine), never a digest or version pin:
# images pick up upstream patches automatically.

# kalip-init fetches the rendered configuration at startup when KALIP_INIT_*
# is set; without it, mount the configuration file directly.
ARG KALIP_INIT_IMAGE=ghcr.io/carlos-sarmiento/kalip-init:latest
FROM ${KALIP_INIT_IMAGE} AS kalip-init

# --- build stage: install everything, compile TS → dist/ ---
FROM node:alpine AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Node 26 no longer ships corepack; install the pnpm package.json pins.
RUN npm install --global "pnpm@$(node -p "require('./package.json').packageManager.split('@')[1]")"
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
COPY viewer ./viewer
RUN pnpm run build \
 && pnpm prune --prod

# --- runtime stage: git + ssh for simple-git, prod deps only ---
FROM node:alpine
# simple-git shells out to `git`; SSH pushes need openssh-client. Without these
# the async push loop dies at runtime. The find+chmod in the SAME layer
# makes files installed under a restrictive build umask readable by an
# arbitrary runtime user. Only files missing o+r are touched, so
# already-correct files (including the node binary) are not duplicated into
# this layer.
RUN apk add --no-cache git openssh-client \
 && find /usr /etc/ssl /etc/ssh ! -perm -o+r -exec chmod a+rX {} +
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY skill ./skill
COPY public ./public
COPY --from=build /app/public/board-viewer.js ./public/board-viewer.js
COPY --from=kalip-init /usr/local/bin/kalip-init /usr/local/bin/kalip-init
COPY --chmod=0755 containers/entrypoint.sh /usr/local/bin/agora-entrypoint
# A restrictive build umask can leave everything created during the build (the
# /app WORKDIR, node_modules, copied files) group-only, unreadable by an
# arbitrary --user. Normalize the whole tree.
RUN chmod -R a+rX /app \
 && chmod a+rx /usr/local/bin/kalip-init /usr/local/bin/agora-entrypoint \
 && mkdir -p /data /run/agora && chmod 1777 /data /run/agora
# Any uid:gid works (the data and runtime directories are world-writable with
# the sticky bit); 10001 is the default.
USER 10001:10001
VOLUME /data
EXPOSE 8700
ENTRYPOINT ["/usr/local/bin/agora-entrypoint"]
CMD ["node", "dist/main.js"]
