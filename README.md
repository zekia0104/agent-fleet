# Agent Fleet

**Local Multi-Agent Orchestration Platform — Planner Brain + CLI Worker Pool + Git Worktree Isolation + Dual Verification.**

一个完全独立运行在本地的多 Agent 研发编排平台：由**顶层大脑**负责拆解方案与审查 Diff，下层 **CLI 工人池**（DeepSeek Harness / OpenAI Codex / 任意自定义 CLI）在隔离的 Git Worktree 中并行干活，自带命令验收 + 大脑审查自动返工闭环与实时 Web 指挥中心。

---

## 核心特性

- **双模顶层大脑（Planner & Reviewer）**
  - **HTTP API 模式**：开箱支持 OpenAI 兼容 API（DeepSeek / OpenAI / 各类中转）、Google Gemini API、Anthropic Claude API。
  - **本机 CLI 模式（免额外 Key）**：可直接复用本机已登录的 `dsh`（DeepSeek Harness）或 `codex`（OpenAI Codex CLI）作为顶层大脑。
- **一等工人池 + 自定义扩展**
  - 内置 **`dsh`**（`dsh --profile headless --json --session-id`）与 **`codex`**（`codex exec --sandbox workspace-write --json`），支持实时流式事件、Token 统计与 Session 续聊。
  - 支持在设置页通过命令模板自由接入本机任意 CLI Agent（如 `kimi`、`grok`、`hermes`、`claude` 等）。
- **可控工作流（Human-in-the-Loop）**
  - 拆解出 DAG 任务图后默认等待你审批方案（也支持勾选自动批准跳过确认）；
  - 按 DAG 拓扑层并行派工，执行全程可暂停、取消、重跑，或直接对任意 Worker **中途插话续聊原 Session**；
  - 全部通过后支持逐分支或一键合并回主分支。
- **Git Worktree 隔离与安全回滚**
  - Git 仓库自动为每个子任务创建独立 `git worktree` 和临时分支，互不踩文件、精准 Diff、合并冲突自动 `merge --abort` 绝不污染主工作区；
  - 非 Git 目录自动降级为串行执行；完全兼容 `dsh-guardrail`。
- **双重自动验收闭环**
  - 工人交卷后先跑真实构建/测试命令，再由顶层大脑结合测试输出和 `git diff` 做 Code Review；
  - 任一环节不通过即自动携带精确报错与审查意见续聊原 Worker 返工（默认最多重试 2 次，超限暂停等待人工介入）。

---

## 环境要求

- **Node.js 22.5+**（直接使用内置 `node:sqlite`，无需安装数据库或 C++ 编译工具）
- **pnpm 9+**
- **Git**（用于 Worktree 隔离与 Diff；非 Git 目录也可运行）
- **至少一种模型来源**：
  - 本机已安装 `dsh`（DeepSeek Harness）或 `codex`（OpenAI Codex CLI），**或**
  - 在网页设置中配置任意 OpenAI 兼容 / Gemini / Anthropic API Key + 一个自定义 CLI Worker。

---

## 快速上手（3 条命令跑起来）

```bash
git clone https://github.com/zekia0104/agent-fleet.git
cd agent-fleet
pnpm install && pnpm build
pnpm start
```

启动后用浏览器打开：

> **http://127.0.0.1:4318**

### 首次使用指引

1. 点击左下角 **「大脑与工人配置」**：
   - 如果你本机装了 `dsh` 或 `codex`，直接选本机 CLI 大脑即可免 Key 运行；
   - 如果使用 API，选择 OpenAI 兼容 / Gemini / Anthropic 并填入你的 API Key 保存即可。
2. 点击左侧 **「+ 添加」** 挂载任意本地项目目录，并可选填默认验收命令（如 `pnpm test`、`pytest`）。
3. 在顶部输入你的需求目标 → 点击 **「让大脑拆单」** → 确认方案 → 围观下方 Agent 并行干活、跑测试、审 Diff，最后一键合并分支。

---

## 开发模式与常用命令

```bash
pnpm dev         # 同时启动后端热重载 (4318) 与前端 Vite (5178)
pnpm typecheck   # 全仓库 TypeScript 严格类型检查
pnpm test        # 运行 shared + server 全部单元测试与集成测试
pnpm build       # 构建 shared / server / web
pnpm start       # 启动生产一体化服务 (http://127.0.0.1:4318)
```

---

## 桌面软件版（Electron / Windows `.exe`）

不想折腾命令行或想发给朋友直接双击安装，可以构建独立的 Windows 桌面端：

- **内置特性**：开箱内置 Node 22 与 SQLite 运行时（朋友无需安装 Node.js / pnpm）、Windows 原生目录选择器（添加项目可直接「浏览...」）、最小化到系统托盘后台挂机、任务拆单/验收完成系统桌面通知。

```bash
pnpm dev:desktop   # 构建并启动桌面端预览
pnpm dist:win      # 打包 Windows 安装包与单文件便携版（输出在 packages/desktop/dist-release/）
```

打包产物位于 `packages/desktop/dist-release/`：
- `Agent Fleet Setup 0.1.0.exe`：标准 Windows 安装向导（支持桌面与开始菜单快捷方式）
- `Agent Fleet 0.1.0.exe`：免安装单文件便携版

---

## 环境变量与安全说明

- `AGENT_FLEET_HOST`：默认 `127.0.0.1`（仅本机可访问，防止未授权访问本机文件与 CLI 额度）
- `AGENT_FLEET_PORT`：默认 `4318`
- `AGENT_FLEET_DB`：默认 `~/.agent-fleet/fleet.db`

> **安全提示**：Agent Fleet 拥有本地文件读写与 Shell 命令执行能力，且 V1 默认不包含用户登录鉴权。请**勿**直接暴露到公网或不可信局域网；如需远程访问自己的实例，请使用 Tailscale / SSH 端口转发。

## License

[MIT](LICENSE)
