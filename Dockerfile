# Agent Hub — 单容器：页面 + API + WS 同端口（8787）
# 数据持久化：挂载 /app/server/data（SQLite、.master.key、uploads）
FROM node:24-bookworm-slim

WORKDIR /app

# 先装依赖（利用层缓存）；tsx 运行时执行 TS，故保留 dev 依赖
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci

COPY shared/ shared/
COPY web/ web/
COPY server/ server/

# 构建前端产物 web/dist（服务端启动时静态托管）
RUN npm run build

ENV AH_HOST=0.0.0.0 \
    AH_PORT=8787 \
    AH_DATA_DIR=/app/server/data \
    NODE_ENV=production

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8787/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["npm", "run", "start"]
