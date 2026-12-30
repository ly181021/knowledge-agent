# Knowledge Agent Server —— 多阶段构建（NestJS + Prisma）
#
# 设计要点：
#   1. 基础镜像用 node:22-bookworm-slim（glibc）——@node-rs/jieba / @prisma/engines /
#      msgpackr-extract 三个 native 包都有 glibc prebuilt，零编译；alpine(musl) 需额外适配。
#   2. prod-deps 基于 builder 跑 pnpm prune --prod，删 devDeps 但保留 @prisma/client 的 generate
#      产物（.pnpm/@prisma+client@*/node_modules/.prisma/client/，PrismaClient 运行时按
#      library.js 的 searchLocations 动态查找）。规避 pnpm 版本号路径硬编码问题。
#   3. render.ts 用 __dirname 回溯 5 层读 src/modules/chatagent/prompts/*.md，runner 必须
#      保留运行时模板（nest build 不复制非 ts 文件）。
#   4. prisma generate 注入 dummy DATABASE_URL（注意：generate 只解析 env() 不连库，但
#      schema.prisma 的 url=env("DATABASE_URL") 缺值会报 "Environment variable not found"）。
#
# Target：
#   - runner（默认）：生产运行
#   - init：DB 初始化容器（基于 builder，保留 prisma CLI + ts-node 跑 migrate/seed）

# ---------- 公共底 ----------
FROM node:22-bookworm-slim AS base
# Prisma 在生成客户端和运行查询时均依赖系统 OpenSSL。
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@10.5.2 --activate
WORKDIR /app

# ---------- builder：全量安装 + 编译 + generate ----------
FROM base AS builder
# 先 COPY 依赖清单（利用层缓存：源码改动不重装依赖）
COPY package.json pnpm-lock.yaml ./
COPY prisma ./prisma
# 全量安装（含 devDeps：prisma CLI / ts-node / nest-cli）
RUN pnpm install --frozen-lockfile
# 生成 Prisma Client：注入 dummy DATABASE_URL（generate 不连库，但需解析 env()）
# pnpm 10 靠 package.json 的 onlyBuiltDependencies 白名单执行 @prisma/engines 下载二进制
RUN DATABASE_URL="mysql://dummy:dummy@dummy:3306/dummy" pnpm prisma generate
# COPY 源码 + 构建配置，编译
COPY tsconfig.json nest-cli.json ./
COPY src ./src
RUN pnpm nest build

# ---------- init：保留 Prisma CLI 和 ts-node，供 Compose 执行迁移与可选 seed ----------
FROM builder AS init

# ---------- prod-deps：只把裁剪后的依赖和 Prisma 生成物交给运行镜像 ----------
FROM builder AS prod-deps
RUN pnpm prune --prod

# ---------- runner：生产运行（默认 target）----------
FROM base AS runner
ENV NODE_ENV=production
COPY --from=builder /app/package.json /app/pnpm-lock.yaml ./
COPY --from=prod-deps /app/node_modules ./node_modules
# 编译产物
COPY --from=builder /app/dist ./dist
# 运行时依赖的 prompt 模板（render.ts 用 __dirname 回溯读取）
COPY src/modules/chatagent/prompts ./src/modules/chatagent/prompts
# prisma schema（部分运行时路径解析可能引用，保留保险）
COPY prisma ./prisma
EXPOSE 3000
CMD ["node", "dist/src/main.js"]
