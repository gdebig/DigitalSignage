FROM node:22-alpine AS builder

WORKDIR /app
RUN npm install -g pnpm

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json .npmrc ./
COPY packages ./packages
COPY apps/server ./apps/server
COPY apps/cms ./apps/cms

RUN pnpm install --frozen-lockfile
RUN pnpm --filter @signage/protocol build
RUN pnpm --filter @signage/engine build
RUN pnpm --filter @signage/server build
RUN pnpm --filter @signage/cms build

FROM node:22-alpine AS runner

# SV-23 / SK1-8: Jalankan kontainer sebagai pengguna non-root tetap (UID/GID 10001)
RUN addgroup -g 10001 -S signage && adduser -u 10001 -S -G signage signage

WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=builder /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=builder /app/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=builder /app/packages/engine/dist ./packages/engine/dist
COPY --from=builder /app/packages/engine/package.json ./packages/engine/package.json
COPY --from=builder /app/apps/server/dist ./apps/server/dist
COPY --from=builder /app/apps/server/src/db/migrations ./apps/server/src/db/migrations
COPY --from=builder /app/apps/server/package.json ./apps/server/package.json
COPY --from=builder /app/apps/cms/dist ./apps/cms/dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps/server/node_modules ./apps/server/node_modules

RUN mkdir -p /app/data/media && chown -R 10001:10001 /app/data && chmod 0700 /app/data

USER 10001:10001
WORKDIR /app/apps/server
EXPOSE 3000
CMD ["node", "dist/index.js"]
