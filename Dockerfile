# Agent Hub — 单容器：页面 + API + WS 同端口（8787）
# 数据持久化：挂载 /app/server/data（SQLite、.master.key、uploads）
FROM node:24-bookworm-slim

# 基础运行时：curl（调试）、ffmpeg（🎬 媒体处理基本技能需要）
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ffmpeg \
  && rm -rf /var/lib/apt/lists/*

# ===== 可选：本地个人技能工具（默认关闭）=====
# 部署者自有环境的技能配套（示例：/godot /game-dev 转发 godot 容器需 openssh-client；/comfyui-pro 编排脚本需 python3）。
# 开启：docker build --build-arg LOCAL_TOOLS=1（compose: build.args.LOCAL_TOOLS: "1"）。
# 脚本在 tools/ 目录（含 godot 三转发 + comfyui-pro 脚本与工作流库），不使用可直接删除目录并去掉下面 COPY。
# godot 访问密钥经 compose 挂载到 /opt/ah-secrets/godot_key（不进镜像、不进 git）。
ARG LOCAL_TOOLS=0
COPY tools/ /opt/ah-tools/
RUN if [ "$LOCAL_TOOLS" = "1" ]; then \
      apt-get update \
      && apt-get install -y --no-install-recommends openssh-client python3 \
      && rm -rf /var/lib/apt/lists/* \
      && cp /opt/ah-tools/godot /opt/ah-tools/godot-shot /opt/ah-tools/godot-export /usr/local/bin/ \
      && chmod +x /usr/local/bin/godot /usr/local/bin/godot-shot /usr/local/bin/godot-export; \
    fi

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

# CLI 编程智能体后端（可选运行时工具；缺哪个只是对应后端不可用）
# 工作区与 DSH 状态通过 volume 持久化：/workspaces 与 /root/.dsh
# 用 npmmirror 源：大包（各 CLI 含原生物料）直连官方源易超时
RUN npm i -g --registry=https://registry.npmmirror.com @openai/codex @anthropic-ai/claude-code @deepseek-ai/dsh

ENV AH_HOST=0.0.0.0 \
    AH_PORT=8787 \
    AH_DATA_DIR=/app/server/data \
    NODE_ENV=production

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8787/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["npm", "run", "start"]
