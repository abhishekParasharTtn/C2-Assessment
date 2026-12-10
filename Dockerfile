# syntax=docker/dockerfile:1

# ---- build stage: install all deps, compile TypeScript, fetch the embedding and reranker models ----
FROM node:22.22.0-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build
# Bake the models into the image so the container runs offline. Empty = use the code defaults
# (see src/embeddings/models.ts). The same values are set in the runtime stage, so the models that
# are baked in are the models that are used.
ARG EMBEDDING_MODEL=""
ARG RERANKER_MODEL=""
ENV EMBEDDING_CACHE_DIR=/app/models \
    EMBEDDING_MODEL=${EMBEDDING_MODEL} \
    RERANKER_MODEL=${RERANKER_MODEL}
RUN node dist/embeddings/download.js

# ---- production dependencies only ----
FROM node:22.22.0-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---- runtime stage ----
FROM node:22.22.0-slim AS runtime
ARG EMBEDDING_MODEL=""
ARG RERANKER_MODEL=""
ENV NODE_ENV=production \
    EMBEDDING_CACHE_DIR=/app/models \
    EMBEDDING_ALLOW_REMOTE=false \
    EMBEDDING_MODEL=${EMBEDDING_MODEL} \
    RERANKER_MODEL=${RERANKER_MODEL}
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/models ./models
COPY package.json ./
# Run as the unprivileged user shipped with the official image.
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
