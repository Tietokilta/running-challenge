# Keep on the Node.js major in package.json's devEngines.
FROM node:22-alpine AS base
WORKDIR /app

FROM base AS pnpm
# pnpm 12 is a native binary. Keep this image on package.json's packageManager
# version.
COPY --from=ghcr.io/pnpm/pnpm:12.25.1-alpine@sha256:19e526cf8380cd8327c4a4a63f552329b0c3f7d90b5d23708f5989729b426d7e /opt/pnpm /opt/pnpm
RUN ln -s /opt/pnpm/pnpm /usr/local/bin/pnpm
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM pnpm AS builder
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir=/pnpm/store
COPY tsconfig.json ./
COPY src ./src
RUN pnpm build

FROM pnpm AS prod-deps
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --prod --frozen-lockfile --store-dir=/pnpm/store

# The runtime image has the production dependencies but not pnpm.
FROM base
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY drizzle ./drizzle
COPY public ./public
EXPOSE 3000
CMD ["node", "dist/index.js"]
