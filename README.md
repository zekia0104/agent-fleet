# Agent Fleet

独立的本地多 Agent 编排平台：**顶层大脑拆解方案与审查 Diff + 下层 CLI 工人池（DeepSeek Harness / Codex / 自定义 CLI）并行干活 + Git Worktree 隔离 + 双重自动验收 + 实时 Web 指挥中心**。

## 核心特性

- **双模顶层大脑（Planner & Reviewer）**
  - **API 为主**：原生支持 OpenAI 兼容（DeepSeek / OpenAI / 中转）、Google Gemini、Anthropic Claude HTTP API。
  - **本机 CLI 可选**：免额外 API Key，可直接复用本机 `dsh`（DeepSeek Harness）或 `codex` 作为顶层大脑。
- **一等工人池 + 可插拔扩展**
  - 内置 **`dsh`**（`dsh --profile headless --json --session-id`）与 **`codex`**（`codex exec --sandbox workspace-write --json`）。
  - 支持在设置页通过模板添加任意自定义 CLI Worker（如 `kimi`、`grok`、`hermes` 等）。
- **可控工作流（HITL）**
  - 大脑先拆解 DAG 方案等待确认（也支持一键开启自动批准）；
  - 批准后按 DAG 拓扑层并行派工；
  - 随时暂停、取消、重跑，或直接对单个 Worker **中途插话续聊原 Session**；
  - 全部通过后支持逐分支或一键合并回主分支。
- **工作区安全隔离**
  - Git 仓库自动为每个子任务创建独立 `git worktree` 和临时分支（互不踩脚、精准 Diff、冲突自动中止不污染主目录）。
  - 非 Git 目录自动降级为串行执行；完全兼容 `dsh-guardrail` 插件。
- **双重自动验收闭环**
  - 工人交卷后先执行真实构建/测试命令（项目默认命令 + 子任务命令），再把命令输出与 `git diff` 提交给大脑做 Code Review；
  - 任一环节未通过则携带精确报错与审查意见续聊原 Worker 自动返工（默认最多 2 次，超限暂停等待人工介入）。

## 快速启动

```bash
pnpm install
pnpm build
pnpm dev
```

- Web 指挥中心（开发模式）：`http://127.0.0.1:5178`
- 后端 API & 生产一体化入口：`http://127.0.0.1:4318`

## 常用脚本

```bash
pnpm typecheck   # 全仓库 TypeScript 类型检查
pnpm test        # 运行 shared 与 server 单元测试和集成测试
pnpm build       # 构建 shared、server、web
pnpm dev         # 同时启动后端 (4318) 与前端 (5178)
```

## 本地数据

默认存储在 `~/.agent-fleet/fleet.db`（Node 22 内置 `node:sqlite`，零外部数据库依赖），可通过环境变量 `AGENT_FLEET_DB` 和 `AGENT_FLEET_PORT` 覆盖。
