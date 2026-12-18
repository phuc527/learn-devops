# syntax=docker/dockerfile:1
# Dùng chung cho mọi service Node (order-api, kitchen-worker, realtime-gw).
# compose: build: { context: services/<svc>, dockerfile: ../node.Dockerfile }

# ---- Stage 1: build (có devDeps, tsc) — bị vứt đi sau khi build ----
FROM node:22-alpine AS build
WORKDIR /app
# Copy file khai báo deps TRƯỚC code: đổi code không làm mất cache layer npm ci
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- Stage 2: runtime — chỉ node + JS đã build + deps production ----
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
# File thuộc root, app chạy bằng user node → app không sửa được code của chính nó
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
# Gọi node trực tiếp (không qua npm): node là PID 1, nhận được SIGTERM để tắt êm
CMD ["node", "dist/main.js"]
