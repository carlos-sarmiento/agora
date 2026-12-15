# Agora host — multi-stage build.
# Base image uses a FLOATING tag (node:alpine), never a digest or version pin:
# images pick up upstream patches automatically.

ARG KALIP_INIT_IMAGE=ghcr.io/carlos-sarmiento/kalip-init:latest
FROM ${KALIP_INIT_IMAGE} AS kalip-init

# --- build stage: install everything, compile TS → dist/ ---
FROM node:alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY viewer ./viewer
RUN npm run build

# --- runtime stage: git + ssh for simple-git, prod deps only ---
FROM node:alpine
# simple-git shells out to `git`; SSH pushes need openssh-client. Without these
# the async push loop dies at runtime. The find+chmod in the SAME layer
# is load-bearing: the CI builder's umask makes apk-installed files group-only
# (git landed 750 ⇒ spawn EACCES for non-root users). Only files missing o+r
# are touched so already-correct files (incl. the 148MB node binary) are not
# duplicated into this layer.
RUN apk add --no-cache git openssh-client \
 && find /usr /etc/ssl /etc/ssh ! -perm -o+r -exec chmod a+rX {} +
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY skill ./skill
COPY public ./public
COPY --from=build /app/public/board-viewer.js ./public/board-viewer.js
COPY --from=kalip-init /usr/local/bin/kalip-init /usr/local/bin/kalip-init
COPY --chmod=0755 containers/entrypoint.sh /usr/local/bin/agora-entrypoint
# The CI builder daemon runs with a restrictive umask, so EVERYTHING created
# during the build (the /app WORKDIR itself, npm-ci'd node_modules, COPY'd
# files) can land group-only — unreadable by an arbitrary --user. Normalize
# the whole tree; do NOT narrow this to the COPY'd paths (tried once: /app and
# node_modules stayed 750/770 on CI even though local builds looked fine).
RUN chmod -R a+rX /app \
 && chmod a+rx /usr/local/bin/kalip-init /usr/local/bin/agora-entrypoint \
 && mkdir -p /data /run/agora && chmod 1777 /data /run/agora
USER 1003:1003
VOLUME /data
EXPOSE 8700
ENTRYPOINT ["/usr/local/bin/agora-entrypoint"]
CMD ["node", "dist/main.js"]
