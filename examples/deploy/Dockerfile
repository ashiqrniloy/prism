FROM oven/bun:1.4.4 AS host
WORKDIR /app
RUN mkdir data && chown bun:bun /app data
USER bun
COPY --chown=bun:bun package.json bun.lock ./
COPY --chown=bun:bun src ./src
RUN bun install --frozen-lockfile --ignore-scripts --production
ENTRYPOINT ["bun", "src/main.ts"]

FROM host AS server
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s CMD ["bun", "-e", "process.exit((await fetch('http://127.0.0.1:8787/healthz')).ok ? 0 : 1)"]

FROM host AS app
