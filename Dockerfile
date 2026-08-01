# ============================
# Stage 1: Build Frontend (Vue)
# ============================
FROM node:22-alpine AS frontend-builder
WORKDIR /app/frontend

# 启用 pnpm (版本由 package.json 的 packageManager 字段锁定)
RUN corepack enable

ARG APP_AUTHOR_NAME="ThorNex"
ARG APP_BACK_WORDS="THORNEX"

ENV VITE_APP_AUTHOR_NAME=${APP_AUTHOR_NAME}
ENV VITE_APP_BACK_WORDS=${APP_BACK_WORDS}

# 复制前端项目定义文件并安装依赖（利用缓存，加速构建）
COPY music-party-web/package.json music-party-web/pnpm-lock.yaml music-party-web/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# 复制前端源代码并编译
COPY music-party-web/ .
RUN pnpm run build

# ============================
# Stage 2: Build Backend (TypeScript / NestJS)
# ============================
FROM node:22-alpine AS backend-builder
WORKDIR /app/backend

RUN corepack enable

# 复制后端依赖定义并预装（利用缓存，加速构建）
COPY backend/package.json backend/pnpm-lock.yaml backend/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# 复制后端源代码并编译
COPY backend/ ./
RUN pnpm run build

# 移除开发依赖，减小运行时体积
RUN pnpm prune --prod

# ============================
# Stage 3: Runtime Image
# ============================
FROM node:22-alpine
WORKDIR /app

# 安装 FFmpeg
RUN apk add --no-cache ffmpeg

# 前端静态资源
COPY --from=frontend-builder /app/frontend/dist ./static

# 后端（编译产物 + 生产依赖）
COPY --from=backend-builder /app/backend/dist ./backend/dist
COPY --from=backend-builder /app/backend/node_modules ./backend/node_modules
COPY --from=backend-builder /app/backend/package.json ./backend/

ENV STATIC_DIR=/app/static
ENV CACHE_DIR=/app/cached_media
ENV QUEUE_DATA_FILE=/app/data/queue-data.json

# 暴露端口
EXPOSE 8080

WORKDIR /app/backend

# 启动命令
ENTRYPOINT ["node", "dist/main.js"]
