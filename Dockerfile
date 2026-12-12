# Worker image: compiled activities + worker, and prebuilt workflow bundles.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npx tsc -p tsconfig.build.json && npx tsx src/bundle.ts build/bundles

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    WORKFLOW_BUNDLE_DIR=/app/build/bundles \
    NODE_OPTIONS=--enable-source-maps
# The Temporal Core SDK loads TLS roots from the OS store; slim images ship none.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/build ./build
USER node
# The CLI ships in the same image: kubectl exec deploy/kyc-worker -- node build/cli.js status a-100
CMD ["node", "build/worker.js"]
