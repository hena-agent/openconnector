FROM node:22-bookworm-slim AS workspace
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/console/package.json apps/console/
COPY apps/byok-vault/package.json apps/byok-vault/

FROM workspace AS build
RUN pnpm install --frozen-lockfile
COPY . .
RUN CONNECTOR_CONSOLE_BASE_PATH=/console pnpm exec turbo run build --filter=@connector/console

FROM workspace AS runtime
RUN pnpm install --prod --frozen-lockfile --filter @connector/console...
COPY --from=build /app/apps/api/dist/src apps/api/dist/src
COPY --from=build /app/apps/api/migrations apps/api/dist/migrations
COPY --from=build /app/ops/disco/service.sh /app/ops/disco/health.mjs ops/disco/
COPY --from=build /app/ops/disco/web.mjs /app/ops/disco/public.mjs apps/api/
COPY --from=build /app/public public/
COPY --from=build /app/apps/console/app/icon.svg apps/console/app/icon.svg
COPY --from=build --chown=node:node /app/apps/console/.next apps/console/.next
COPY --from=build /app/apps/console/next.config.ts /app/apps/console/launch.mjs apps/console/
ENV NODE_ENV=production CONNECTOR_CONSOLE_BASE_PATH=/console
USER node
CMD ["sh", "ops/disco/service.sh", "start"]
