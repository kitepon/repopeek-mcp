# syntax=docker/dockerfile:1
# Multi-stage build for repopeek-mcp

FROM node:22-alpine AS builder
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# --- Runtime image ---
FROM node:22-alpine AS runtime
LABEL io.modelcontextprotocol.server.name="io.github.kitepon/repopeek-mcp"
LABEL org.opencontainers.image.source="https://github.com/kitepon/repopeek-mcp"
LABEL org.opencontainers.image.licenses="MIT"
WORKDIR /app

# Never ship a stale base: Upgrade the CA bundle and fail the build on an old Node.
ARG NODE_MIN_VERSION=22.23.4
RUN apk upgrade --no-cache ca-certificates ca-certificates-bundle \
 && node -e "const n=process.versions.node.split('.').map(Number),m=process.argv[1].split('.').map(Number);for(let i=0;i<3;i++){if(n[i]>m[i])process.exit(0);if(n[i]<m[i]){console.error('node '+process.versions.node+' < '+process.argv[1]+' (rebuild with --pull)');process.exit(1)}}" "$NODE_MIN_VERSION"

# Every read goes through git.
RUN apk add --no-cache git

RUN addgroup -S mcp && adduser -S mcp -G mcp

COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist

# OAuth store, wrapped store key and github-mode bare clones (mounted as a volume)
RUN mkdir -p /data && chown -R mcp:mcp /data /app
VOLUME ["/data"]

USER mcp

ENV NODE_ENV=production
ENV REPOPEEK_DATA_DIR=/data
ENV PORT=39230

EXPOSE 39230

CMD ["node", "dist/server/http.js"]
