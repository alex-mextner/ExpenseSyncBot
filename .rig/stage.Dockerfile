# Stage image contains application bytes; the installed Rig receiver supplies its isolated runtime.
FROM oven/bun:1.4.2@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY index.ts tsconfig.json bunfig.toml ./
COPY src ./src
COPY scripts ./scripts
COPY libs ./libs
RUN bun install --cwd src/services/bank/ZenPlugins --ignore-scripts
RUN bun build ./index.ts --target=bun --packages=external --outdir=/tmp/stage-entrypoint-check \
    && rm -rf /tmp/stage-entrypoint-check
ENV HOME=/tmp BUN_RUNTIME_TRANSPILER_CACHE_PATH=/tmp/bun-cache
USER 65532:65532
CMD ["bun", "--no-env-file", "run", "index.ts"]
