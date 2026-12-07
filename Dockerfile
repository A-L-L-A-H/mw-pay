FROM oven/bun:1.4.5-alpine AS runtime
WORKDIR /app

COPY package.json bun.lock ./
COPY packages ./packages
COPY migrations ./migrations
COPY scripts ./scripts
COPY tsconfig.json ./

RUN bun install --frozen-lockfile --production

ENV NODE_ENV=production
EXPOSE 8080
USER bun

CMD ["bun", "run", "start"]
