# Agent Hub — 单容器：页面 + API + WS 同端口（8787）
# 数据持久化：挂载 /app/server/data（SQLite、.master.key、uploads）
FROM node:24-bookworm-slim

# 基础运行时：curl（调试）、ffmpeg（🎬 媒体处理基本技能）、git / python3 / openssh-client（智能体常用工具箱）
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ffmpeg git python3 openssh-client \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 先装依赖（利用层缓存）；tsx 运行时执行 TS，故保留 dev 依赖
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci

# CLI 编程智能体后端（可选运行时工具；缺哪个只是对应后端不可用）
# 放在源码拷贝之前：这几个包很大但极少变，缓存住就不会每次部署重装。
# 用 npmmirror 源：大包（各 CLI 含原生物料）直连官方源易超时
RUN npm i -g --registry=https://registry.npmmirror.com @openai/codex @anthropic-ai/claude-code @deepseek-ai/dsh

# 游戏试玩工具 godot-play 运行时：headless Chromium（WebGL 走 swiftshader），
# 让智能体能像玩家一样打开游戏 Web 构建——点击/按键/刷新/换视口 + 连续截图 + JS 报错收集
RUN npm i --no-save playwright \
 && PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright npx playwright install chromium --with-deps \
 && rm -rf /var/lib/apt/lists/*

COPY shared/ shared/
COPY web/ web/
COPY server/ server/

# 构建前端产物 web/dist（服务端启动时静态托管）
RUN npm run build

ENV AH_HOST=0.0.0.0 \
    AH_PORT=8787 \
    AH_DATA_DIR=/app/server/data \
    NODE_ENV=production \
    PATH="/opt/ah-tools/bin:${PATH}"

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8787/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["npm", "run", "start"]
