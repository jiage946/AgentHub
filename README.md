# Agent Hub

本机运行的多智能体聊天网页：与**父智能体**对话、创建带独立系统设定的**子智能体**（默认继承父模型，也可换）、把他们**拉进群聊**协作。

设计文档见 [docs/design.md](docs/design.md)。

## 快速开始

要求：Node.js ≥ 22.5（使用内置 `node:sqlite`，无任何原生编译依赖）。

```bash
npm install

# 方式一（推荐，日常使用）：单端口
npm run build        # 构建前端
npm run start        # http://127.0.0.1:8787 —— 页面 + API + WS 同一个地址

# 方式二（开发前端时用）：热更新
npm run dev:server   # 后端 :8787
npm run dev:web      # 前端 http://localhost:5175（自动代理 API/WS）
```

## 第一次使用

1. 打开页面 → 点 **设置**
2. **添加提供商**（任何 OpenAI 兼容服务），例如：
   - DeepSeek：Base URL `https://api.deepseek.com/v1`，Key 到 platform.deepseek.com 申请，模型 `deepseek-chat`
   - 本地 Ollama：Base URL `http://127.0.0.1:11434/v1`，Key 随意填，模型如 `qwen2.5:14b`
3. 点该提供商的 **测试**，通过后在 **全局默认模型** 里选中它并保存
4. 回到聊天，开聊 🎉

API Key 只存在服务端本机（`server/data/`，AES-256-GCM 加密），前端永不接触明文。

## 项目结构

```
agent-hub/
├─ shared/        前后端共享的协议与 DTO 类型
├─ server/        Fastify + node:sqlite + OpenAI 兼容客户端 + WS 网关
│  └─ scripts/    mock-llm（假模型）与 smoke（端到端冒烟测试）
├─ web/           React 19 + Vite + Tailwind 4
└─ docs/          design.md 设计文档 · impl-notes.md 实现说明
```

## 验证

```bash
npm run typecheck            # 两端类型检查
npm run dev:server &         # 起后端
npm run smoke -w server      # 端到端冒烟测试（自带假模型，不耗 API）
```

## 里程碑进度

- [x] **M1** 骨架 + 提供商管理 + 父智能体流式聊天
- [x] **M2** 子智能体管理（独立系统设定、继承/自定义模型、归档）+ 单聊
- [x] **M3** 群聊（@提及模式：点名应答、@所有人、成员邀请/移除、群设置）
- [x] **M4** 群自动模式（去中心化自判决）+ 任务工具（网页抓取/天气/时间/计算器）+ 接力 handoff
- [x] **M5** 对话式建智能体（父智能体管理工具）、用量统计、会话导出、失败重试
- [x] **v0.6** 消息队列（发出即返回不阻塞）+ 自动接话改去中心化 + 模式切换即时打断连锁
- [x] **v0.10** CLI 编程智能体后端：连接本机 Codex CLI / Claude Code CLI / DeepSeek Harness CLI，每个智能体绑定独立工作区目录，会话自动续接同一 CLI 任务
- [x] **v0.11** 主智能体运行模式切换：与主智能体单聊时可一键切到 CLI + 工作区（像 DSH 那样开目录干活），按会话独立、随时切回模型 API

## 功能速览

- **父智能体**：主入口；对它说"帮我建个会××的子智能体"会自动调用 `create_agent` 工具完成，也能一句话拉群
- **子智能体**：独立系统设定 + 工具授权；模型默认继承全局默认，也可指定其他提供商
- **群聊**：两种驱动 —— @提及模式（点名才答）与 **自动接话（去中心化）**：每条消息都发给全体在线成员，各自用角色设定判断"要不要接话"，默认沉默；连锁有轮次上限防刷屏
- **发出不阻塞**：生成中可继续发消息，进入服务端队列按序处理；随时"停止"中断；自动接话中途切回 @提及即终止连锁
- **任务工具**：`web_fetch` / `weather`（Open-Meteo 免 Key）/ `now` / `calculator`，执行过程是可展开的任务卡；成员间可转交任务（上限 2 跳）
- **CLI 编程智能体**：智能体后端可选本机 CLI（Codex / Claude Code / DeepSeek Harness），绑定绝对路径工作区——CLI 在其中读写文件、执行命令；同一会话内自动续接该 CLI 任务（session 持久化），改工作区或换 CLI 会重开新会话；改配置前请确保本机安装并登录了对应 CLI（设置页可查可用性）
- **主智能体开工作区**：和主智能体单聊的输入框左下有运行模式芯片，默认「💬 模型 API」；点一下选 DeepSeek Harness / Codex / Claude Code 并填（或浏览/新建）工作区目录，之后这个对话里主智能体就经该 CLI 在你的目录里干活——每条会话独立记忆自己的模式，随时可切回。适合"打开某个项目目录，让主智能体直接上手改"
- **可靠性**：失败消息红色提示 + 一键重试；停止生成即时中断并保留部分内容；所有会话持久化
- **透明度**：每条回复标注实际模型；设置页可查看按模型/按天的 token 用量
- **导出**：会话可导出 Markdown
