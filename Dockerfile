# Agora host — multi-stage build.
# Base image uses a FLOATING tag (node:alpine), never a digest or version pin:
# images pick up upstream patches automatically.

# --- build stage: install everything, compile TS → dist/ ---
FROM node:alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# --- runtime stage: git + ssh for simple-git, prod deps only ---
FROM node:alpine
# simple-git shells out to `git`; SSH pushes need openssh-client. Without these
# the async push loop dies at runtime.
RUN apk add --no-cache git openssh-client
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY public ./public
# COPY preserves build-context file modes; a CI checkout with a restrictive
# umask produces root-only files that an arbitrary --user (D-any-UID) can't
# read. Normalize the COPY'd paths only — node_modules is created in-image by
# npm ci and already world-readable; chmodding it would bloat a whole layer.
RUN chmod -R a+rX dist public package.json package-lock.json
VOLUME /data
EXPOSE 8700
CMD ["node", "dist/main.js"]
