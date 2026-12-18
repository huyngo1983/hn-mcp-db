# syntax=docker/dockerfile:1

# ------------------------------------------------------------------------------
# Stage 1: Build TypeScript -> JavaScript (ESM)
# ------------------------------------------------------------------------------
FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ------------------------------------------------------------------------------
# Stage 2: Minimal Production Runtime
# ------------------------------------------------------------------------------
FROM node:22-alpine AS runner

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder --chown=node:node /app/dist ./dist
COPY --chown=node:node data/*.html ./data/
COPY --chown=node:node public ./public

USER node

EXPOSE 3100

CMD ["node", "dist/index.js"]
