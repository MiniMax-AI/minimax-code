<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/wordmark-light.svg">
    <img src="docs/assets/wordmark-light.svg" alt="MiniMax Code" width="760">
  </picture>
</p>

<h1 align="center">MiniMax Code</h1>
<p align="center">开源 Agentic Coding Harness 与本地运行时 —— 涵盖交互式终端 TUI、Headless CLI、TypeScript 与 Python 官方 SDK、ACP 服务及 Bunny 多工作线协调器。</p>
<p align="center">
  <a href="https://code.minimax.cn/about"><strong>下载 MCode</strong></a> ·
  <a href="#快速开始"><strong>安装 CLI</strong></a> ·
  <a href="#技术报告">技术报告</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#多端接入与-sdk">SDK 与 ACP</a> ·
  <a href="#bunny-协调器预览">Bunny 预览</a> ·
  <a href="docs/README.md">文档</a> ·
  <a href="CONTRIBUTING.md">参与贡献</a>
</p>
<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>
<p align="center">
  <a href="https://code.minimax.cn/about"><img src="docs/assets/download.svg" alt="下载 MiniMax Code：macOS、Windows 与 CLI"></a>
  <a href="https://arxiv.org/abs/2612.13801"><img src="docs/assets/arxiv.svg" alt="arXiv: 2612.13801"></a>
  <img src="docs/assets/source-preview.svg" alt="Source preview">
  <img src="docs/assets/node.svg" alt="Compatibility: Node.js 22.19+, 24.2+, 25, and 26">
  <a href="LICENSE-STATUS.md"><img src="docs/assets/license.svg" alt="First-party default license: MIT"></a>
</p>

**MiniMax Code（`mcode`，v0.8.5）** 将交互式终端编码 Agent 与进程内 Agentic Runtime 融为一体。你可以使用 MiniMax 账号 / Token Plan，也可以通过 BYOK 接入兼容 OpenAI、Anthropic 和原生 Google Gemini 协议的模型——无论是在终端交互开发、CI 流水线批处理、Node.js 与 Python 业务代码调用，还是在支持 Agent Client Protocol（ACP）的编辑器中使用，底层都共享同一套会话与工具运行时。

| 核心支柱 | 仓库已开源能力 |
| --- | --- |
| **Bunny 协调器（预览）** | 面向多事项并行的“AI Chief”长程主对话，内置 SQLite 工作状态账本、分段上下文压缩、多事项工作线（`/space`）、后台委派任务与交付物浏览面板（`/library`）。 |
| **PTC 与上下文工程** | 默认开启 QuickJS WebAssembly 沙盒工具编排（`run_code`）、会话级 `store` / `load` 与脚本复用，配合保留可用命令和失败路径的缓存友好型自动压缩。 |
| **多端统一运行时** | 交互式终端 TUI（`mcode`）、Headless CI 执行与代码审查（`mcode exec` / `exec review`）、官方 [TypeScript](packages/code-sdk/README.md) 与 [Python](packages/code-sdk-python/README.md) SDK 及 [ACP](packages/code-acp/README.md) 编辑器服务。 |
| **开放模型、MCP 与沙盒** | 支持 MiniMax 账号 / Token Plan 与四协议 BYOK（OpenAI、Anthropic、Gemini）、多模态体积预算、远程 MCP OAuth + `tool_search` 按需披露、Plugin V1 + Hooks、无头浏览器 `run_script` 与原生系统沙盒。 |

<p align="center"><a href="https://arxiv.org/abs/2612.13801">在 arXiv 阅读技术报告 →</a> · <a href="docs/MiniMax_Code_Technical_Report_ZH.pdf">中文版 PDF →</a> · <a href="docs/architecture.md">了解运行时架构边界 →</a> · <a href="packages/tui/CHANGELOG.zh-CN.md">查看 0.8.5 更新日志 →</a> · <a href="docs/demo.md">观看真实演示录像 →</a></p>

## 技术报告

**MiniMax Code: Harness Engineering for Agent Efficiency** —— [arXiv:2612.13801](https://arxiv.org/abs/2612.13801) · [中文版 PDF](docs/MiniMax_Code_Technical_Report_ZH.pdf) · [英文原版 PDF](docs/MiniMax_Code_Technical_Report.pdf)

Agent Harness 常被视作模型外的一层薄封装；然而在 230 道任务上用同一 M4 checkpoint 横向评测八款主流 Coding Harness 的结果表明，尽管第一梯队得分趋同，单任务 Token 消耗却相差近三倍。如果一个 Agent 靠消耗用户精力来换取算力节省，本质上只是把账单转嫁成了人类注意力税。为此，我们在非劣效质量门禁下将全系统效率定义为“单位稀缺资源产出的被采纳工作量”，并沿三个以人为中心的层级展开建模：**Token 效率**（*Token Efficiency*，消除每轮平方级上下文重复读取）、**注意力效率**（*Attention Efficiency*，通过非对称模型协同将开发者从多窗口盯屏监工中解放出来）与**杠杆效率**（*Leverage Efficiency*，将验证过的工作流沉淀为跨任务复利增值的 Skills、Plugins 与 Mini Apps）。围绕三层协同工程化的 MiniMax Code 位于帕累托前沿——以减少 **57% 的 Token**（不到单任务一半的 Token 成本）对齐 Claude Code 的前沿质量，没有任何一款 Harness 能在消耗更少 Token 的同时取得更高得分——并以 MIT 协议开源。

![MiniMax Code 全系统效率：三层 Agent 效率框架与 230 道任务上的八款 Harness 帕累托前沿](docs/assets/technical-report-overview.png)

## 核心能力

### Agentic Harness 与程序化工具编排（PTC）

- **默认开启 QuickJS 沙盒工具编排（`run_code`）**：Agent 无需每轮单次往返调用工具，而是直接在内置 QuickJS WebAssembly 沙盒中编写 JavaScript 程序，单轮并发编排 `read`、`grep`、`glob`、`web_fetch` 等调用，在沙盒内完成大输出过滤与结构化聚合，仅将精简结论带回模型上下文。配合可选的会话级 `store` / `load`（`beta.ptcStore`）与可复用脚本（`beta.ptcScripts`）进一步降低多步任务上下文膨胀；如需传统直调可传入 `--no-ptc`。
- **缓存友好的上下文压缩工程**：基于 Token 预算自动触发压缩（支持 `compactionTriggerAt`、独立 `compaction.model` 及 BYOK 提示词缓存前缀复用），在归纳长对话的同时保留可直接复用的命令与已排除的失败路径；随时可通过 `/context`、`/compact`、`/fork`、`/rewind` 检视或重塑会话历史。
- **高韧性长程执行**：统一重试预算自动遵循 `Retry-After` 与限流重置响应头，支持断流续接、重复循环检测，以及思考耗尽输出上限时的自动精简重试。

### 多智能体协作、并发旁路问答与 Bunny 协调器

- **Subagents 与 24 小时后台任务**：支持将代码检索、开发或验收委派给内置子代理（`explore`、`worker`、`verifier`）、自定义 Agent 或插件子代理；后台 Shell 命令支持最长 24 小时 `timeout_ms`（`86400000` ms），可通过 `/tasks` 实时查看进度。
- **并发旁路提问（`/btw`）**：主任务长时运行期间，随时通过 `/btw`（含 ACP 编辑器侧 `mcode/session/btw`）基于最新已提交边界发起并发旁路问答，既不打断主任务执行，也不污染主对话上下文。
- **Plan、代码审查与 `/goal` 目标自治**：支持 `Shift+Tab`（或 `/plan`，`Ctrl+O` 展开全文）切换规划模式，用 `/review` 或 `mcode exec review` 审查本地 Git 变更，用 `/goal` 设置带 Token 预算的多轮自治目标，并在源码/测试构建中通过 `/advisor`（`--advisor`）搭配第二模型做架构权衡评审。
- **Bunny 协调器（架构预览）**：仓库已完整开源多工作线“AI 幕僚长”协调运行时（`packages/local-runtime-v2/src/service/bunny`），内置 SQLite 工作状态账本、分段上下文压缩、多事项工作线（`/space`）、后台委派任务与交付物面板（`/library`）。

### 开放模型生态、多模态输入与安全扩展

- **MiniMax 账号与四协议 BYOK**：支持 MiniMax 中国大陆或海外账号登录，也支持接入 `anthropic-messages`、`openai-completions`、`openai-responses` 及原生 `google-generative-ai`（Gemini）协议的自定义端点，支持多 Key 轮询（`options.apiKeys`）与自定义中转鉴权头。
- **多模态与媒体体积预算**：在声明支持的模型上处理图像、PDF、音频与视频输入，内置统一的 `requestMedia` 编码预算与超限请求（HTTP 413）自动降级重试，并集成 `mcode-tools` 多模态工具与托管连接器。
- **远程 MCP OAuth 与渐进式工具披露**：通过 `/mcp` 或 `mcode mcp login <name>` 完成远程 OAuth MCP 服务授权（覆盖用户配置、项目 `.mcp.json` `--project`、本地插件 `--plugin`，以及 SSH 下的 `--no-browser` 回调粘贴）；当 MCP 工具超过 64 个或 Schema 体积过大时，自动通过 `tool_search` 按需加载。
- **Plugin V1、Hooks 与原生系统沙盒**：支持官方插件市场与本地插件扩展（已公开 [Plugin V1 包格式规范](docs/plugins/package-format-v1.md)、JSON Schema 与零依赖校验器 `pnpm check:plugin`）、同步生命周期 [Hooks](docs/hooks.md)、带 QuickJS `run_script` 的受控标签页无头浏览器、可恢复回收站删除保护及跨平台原生沙盒（`third_party/sandbox-runtime`）。

账号管理、自动更新、脱敏反馈与有界诊断能力均包含在内。托管工具与云端能力需要联网及相应账号授权，详细边界见[能力与服务边界](docs/tui-capabilities.md)。

## 多端接入与 SDK

所有接入形态均驱动同一套本地运行时与持久化会话存储（默认位于 `~/.minimax`，指定 `--profile <name>` 或 `MINIMAX_PROFILE` 时位于 `~/.minimax-<name>`）。

| 接入面 | 启动入口 | 适用场景 |
| --- | --- | --- |
| **交互式 TUI** | `mcode [prompt]` | 日常终端编码、规划与 diff 审阅、交互式权限确认、`/btw` 旁路问答与会话管理。 |
| **Headless CLI** | `mcode exec [prompt]` | CI/CD 流水线、Shell 脚本批处理、`--output-schema` 结构化输出与自动化评测。 |
| **Headless 代码审查** | `mcode exec review` | 自动审查工作区已暂存、未暂存与未跟踪的本地代码变更。 |
| **TypeScript SDK** | [@minimax-ai/code-sdk](packages/code-sdk/README.md) | 零运行时依赖，在 Node.js 服务、CI 机器人或编排器中以编程方式驱动多轮会话。 |
| **Python SDK** | [minimax-code-sdk](packages/code-sdk-python/README.md) | 面向 Python 3.10+，提供异步（`MCode`）与同步阻塞（`SyncMCode`）多轮会话及流式事件接口。 |
| **ACP 服务** | `mcode acp` / [@minimax-ai/code-acp](packages/code-acp/README.md) | 接入支持 Agent Client Protocol 的编辑器与客户端（Zed、JetBrains、Neovim 等）。 |

<details>
<summary><strong>TypeScript SDK 示例</strong>（<code>npm install @minimax-ai/code-sdk</code>）</summary>

```ts
import { MCode } from "@minimax-ai/code-sdk";

const mcode = new MCode();
const thread = mcode.startThread({
  cwd: "/path/to/repo",
  permission: "smart",
});

const turn = await thread.run("定位并修复失败的单测", {
  files: ["./ci.log"],
  timeoutMs: 10 * 60_000,
});
console.log(thread.id, turn.finalResponse, turn.usage);
```

流式读取（`runStreamed`）、会话续跑（`resumeThread`）与 CLI 路径解析规则见 [packages/code-sdk/README.md](packages/code-sdk/README.md)。

</details>

<details>
<summary><strong>Python SDK 示例</strong>（<code>pip install minimax-code-sdk</code> 或 <code>uv add minimax-code-sdk</code>）</summary>

```python
import asyncio
from minimax_code import MCode, ThreadOptions


async def main() -> None:
    client = MCode()
    thread = client.start_thread(ThreadOptions(cwd=".", permission="smart"))

    turn = await thread.run("用一句话概括这个仓库的架构。")
    print(turn.final_response, turn.usage)

    # 保存 thread.id，稍后在同一工作区恢复该会话
    resumed = client.resume_thread(thread.id, ThreadOptions(cwd="."))
    print((await resumed.run("列出顶层 packages 目录下的子包。")).final_response)


asyncio.run(main())
```

同时内置同步客户端 `SyncMCode` 与异步流式生成器 `run_streamed()`，详见 [packages/code-sdk-python/README.md](packages/code-sdk-python/README.md)。

</details>

<details>
<summary><strong>Headless CLI 与零依赖 ACP 启动器示例</strong></summary>

```bash
# 在 CI 中以流式 JSON 运行非交互任务
mcode exec --cwd /path/to/repo --permission smart --output-format stream-json "修复 lint 报错"

# 自动审查本地未提交变更并输出报告
mcode exec review --cwd /path/to/repo -o review-report.md

# 零依赖 ACP 启动器（冷启动立即响应 ACP initialize 握手，并自动复用或引导安装 mcode）
npx -y @minimax-ai/code-acp@latest acp
```

`mcode acp` 支持 `--profile <name>`、`contextWindow` 上下文窗口配置与用量上报、带 `session/set_model` 的结构化 `models` 目录，以及并发 `mcode/session/btw` 旁路提问。

</details>

## 快速开始

### 1. 安装 MCode

> 需要桌面客户端？**[前往官网下载 macOS 或 Windows 桌面版 →](https://code.minimax.cn/about)**（详见[桌面版与问题反馈](#桌面版与问题反馈)）。

按操作系统选择官方一键安装器。安装器会安装最新版 CLI，并在需要时自动准备兼容的 Node.js 运行时，无需 `sudo` 或管理员权限；一键安装器目前不支持 Alpine / musl Linux。

**macOS / Linux / WSL**

```bash
curl -fsSL https://filecdn.minimax.chat/public/install.sh | bash
```

**Windows（PowerShell）**

```powershell
irm https://filecdn.minimax.chat/public/install.ps1 | iex
```

脚本在 macOS / Linux / WSL 上默认安装到 `~/.minimax-code`，在 Windows 上默认安装到 `%USERPROFILE%\.minimax-code`。POSIX 启动器为 `bin/mcode` 和 `bin/mcode-tools`；Windows 启动器为 `mcode.cmd` / `mcode.ps1` 和 `mcode-tools.cmd` / `mcode-tools.ps1`。安装前设置 `MCODE_INSTALL_DIR` 可更改安装位置。移除 CLI 的方法见[卸载](#卸载)。

**npm** —— 适用于已安装 **Node.js 22.19+（22.x）、24.2+（24.x）、25 或 26** 的环境：

```bash
npm install -g @minimax-ai/code@latest --registry=https://registry.npmjs.org/ --ignore-scripts=false --include=optional --allow-scripts=@minimax-ai/code,better-sqlite3
```

该命令使用公共 npm registry，包含可选的 SQLite 原生依赖并允许执行安装脚本。版本固定与 Node.js 兼容说明见[安装指南](docs/installation.md)。

重新打开终端后验证安装：

```bash
mcode --version
mcode --help
```

参阅官网的[快速开始](https://agent.minimaxi.com/docs/cli/quick-start)、[功能与配置](https://agent.minimaxi.com/docs/cli/features)和[故障排查](https://agent.minimaxi.com/docs/cli/faq)。

### 2. 登录账号或配置 API Key

中国大陆账号运行：

```bash
mcode login
```

Global 账号运行：

```bash
mcode login --region global
```

在浏览器中完成登录后启动 `mcode`，可通过 `/status` 查看账号与额度、`/provider` 管理凭证提供方、`/model` 切换模型或思考强度。退出登录运行 `mcode logout`。

Token Plan 需要账号及可用额度。从本仓库构建的版本与已发布的 npm CLI `@minimax-ai/code@0.8.5` 默认均将用户数据保存在 `~/.minimax`（通过 `--profile <profile>` 或 `MINIMAX_PROFILE` 选择配置集时为 `~/.minimax-<profile>`）。`MINIMAX_DATA_DIR` 或 `MAVIS_DATA_DIR` 可覆盖数据目录；安装脚本使用的 `~/.minimax-code` 安装目录与用户数据目录相互独立。查找或清理配置与会话前，请参阅[账号与数据](docs/installation.md#accounts-and-data)。

<details>
<summary><strong>使用自己的 API Key（BYOK：OpenAI、Anthropic 或 Google Gemini）</strong></summary>

BYOK 无需先登录 MiniMax 账号。先在当前 shell 中设置环境变量 `MCODE_PROVIDER_API_KEY`，再添加提供方（请将示例地址、协议格式和模型名替换为实际配置）：

```bash
mcode provider add --name my-provider --base-url https://example.com/v1 \
  --api-format openai-completions --model my-model \
  --api-key-env MCODE_PROVIDER_API_KEY --use
mcode
```

支持的 `--api-format` 协议：`openai-completions`、`openai-responses`、`anthropic-messages` 与 `google-generative-ai`。

`--use` 会先测试第一个模型，成功后保存并设为默认模型；连接测试失败时不保存。省略 `--use` 则仅保存而不测试或切换默认模型。对于自定义或本地模型，可添加 `--context-limit 32768 --output-limit 4096`（正安全整数，应用于每个重复传入的 `--model`），支持图像输入时可加 `--support-image`。使用 `mcode provider list --json` 查看已配置上限；连接检查与单次运行 `--model` 覆盖用法见[模型示例](docs/examples.md#2-choose-your-own-model)。

通过该命令添加的提供方保存在当前 profile `config.yaml` 的 `custom_provider` 下（支持通过 `options.apiKeys` 配置多 Key 轮询），`minimax_api` 保留给官方 MiniMax API。若第三方中转端点提供 Anthropic 兼容接口且要求 `Authorization: Bearer` 鉴权，可在 `config.yaml` 中配置自定义 headers，详见[第三方中转与自定义鉴权头](docs/examples.md#third-party-relays-and-custom-auth-headers)。

</details>

### 3. 在自己的项目中使用

进入项目目录直接启动交互式 TUI，或在启动时附上任务描述：

```bash
cd /path/to/your/project
mcode "查找失败的单测，修复实现并运行相关测试验证。"
```

使用 `mcode init .` 分析代码库并生成或更新 `AGENTS.md` 项目指引。之后可通过 `mcode --continue` 恢复当前工作区最近一次会话，或用 `mcode --session` 打开会话选择器。

| 操作 | 快捷键 / 斜杠命令 |
| --- | --- |
| 发送消息，或在运行中引导当前回合 | `Enter`（或 `/steer <message>`） |
| 在任务运行中将后续消息加入队列 | `Alt+Enter` |
| 不打断当前任务发起并发旁路提问 | `/btw <question>` |
| 引用工作区文件或目录 | `@` |
| 切换 Plan Mode / 查看完整计划 | `Shift+Tab`（Plan Review 中按 `Ctrl+O`） |
| 切换权限模式（`ask`、`auto`、`full`） | `Alt+M`（或 `/permission`） |
| 审查本地变更 / 管理自治目标与后台任务 | `/review` · `/goal` · `/tasks` |
| 查看上下文占用、压缩、分叉或回退历史 | `/context` · `/compact` · `/fork` · `/rewind` |
| 管理模型、MCP 服务、插件与偏好设置 | `/model` · `/mcp` · `/plugins` · `/settings` |
| 中断正在运行的任务或关闭面板 | `Esc` |

<details>
<summary><strong>轻量对话模式（<code>--mode lightweight</code>）与交互式上手示例</strong></summary>

**轻量对话模式**：对于不需要访问本地文件或工具的通用问答，可使用 `mcode --mode lightweight "解释 DNS 缓存的工作原理。"` 或 `mcode exec --mode lightweight "概述 CAP 定理。"` 创建新会话。轻量模式不加载工作区指令、Skills、memory 块、MCP Schema 与本地工具；会话模式在根会话创建时固定（不可与 `--session` 或 `--continue` 混用，子代理、`/compact` 与 ACP 保持标准模式）。

**Pocket Pet 交互式示例**：用两条提示词从零依赖浏览器小宠物做出带长按暂停与庆祝动画的番茄钟：

[![Pocket Pet：从会眨眼到会陪你专注](docs/assets/pocket-pet-demo.png)](docs/demo.md)

```bash
git clone https://github.com/MiniMax-AI/minimax-code.git
cd minimax-code
node examples/pocket-pet/setup.mjs ../my-pocket-pet
cd ../my-pocket-pet && node serve.mjs
```

浏览器访问 `http://127.0.0.1:4173`（也可在仓库根目录运行 `node examples/pocket-pet/serve.mjs finished` 并加 `?demo=1` 直接体验 10 秒演示成品）。让 CLI 修改代码需要带可用额度的 MiniMax 账号或兼容 BYOK API，模型调用可能产生费用。

[Pocket Pet 完整教程](examples/pocket-pet) · [真实演示录像](docs/demo.md) · [小型代码修复示例](examples/clamp) · [模型、搜索与 MCP 示例](docs/examples.md)

</details>

## Bunny 协调器预览

`0.8.5` 版本在 `packages/local-runtime-v2/src/service/bunny` 与 `packages/tui/src/tui/features/bunny` 中完整开源了 **Bunny**——MiniMax Code 面向并行长程工作的协调器 Agent（“AI Chief”）。不同于在多个孤立会话间反复补充背景，Bunny 围绕一段长期延续的主对话组织工作：

- **工作状态账本与分段压缩**：在独立 SQLite 存储（`bunny-store`）中持久化事项空间、目标上下文与任务状态，并对早期对话做原地分段压缩。
- **事项工作线（Spaces）与后台委派（Assignments）**：按事项组织多条并行工作流，将耗时编码与执行委派给后台任务会话，并通过只读辅助子代理（`explore`、`verifier`）独立核验产出。
- **专属 TUI 交互命令**：使用 `/space [query | clear]` 查看或切换当前事项，`/library` 浏览所有交付文件并一键跳转至产出该文件的任务会话，`/tasks` 查看后台任务，`/new-bunny [message]` 在保留长期账本的前提下原地开启新对话片段。

**如何体验 Bunny**：在公网正式发布包（`prod`）中，Bunny 目前默认受远端灰度策略门控（`--bunny` 命令行快捷参数也仅在内部发行包注册）。当你从本仓库构建源码运行，或在账号/环境允许且 `config.yaml` 已开启 `bunny.enabled: true` 时，可通过环境变量在交互式 TUI 中进入 Bunny 主对话：

```bash
MCODE_TUI_DEFAULT_AGENT=bunny pnpm mcode
```

## 仓库架构与从源码构建

`TUI / exec / ACP → CliService → Local Applications → Session / Turn / Bunny / Agent Services → Pi / 模型提供方 / 沙盒工具链`

| 目录路径 | 模块职责 |
| --- | --- |
| `packages/tui` | 交互式终端界面、Headless `mcode exec` / `exec review` 与 `mcode acp` 适配器。 |
| `packages/local-runtime-v2` | 进程内会话、队列、Turn 编排、上下文压缩、Memory 与 Bunny 协调器核心服务。 |
| `packages/harness` 与 `packages/agent-core` | Agent 执行主循环、系统提示词拼装、Token 估算与缓存断点、流式重试恢复引擎。 |
| `packages/agent-modules/*` | 模块化运行时能力：`context-manager`、`mcp`、`permission`、`plugin-hooks`、`skills`、`goal`、`cron`、`background-task`、`runaway-guard`、`system-reminder`、`session-report`、`conversation-contract`。 |
| `packages/agent-tools` 与 `packages/browser-core` | 文件/检索/Shell 工具集、QuickJS PTC `run_code` 沙盒宿主，以及受控标签页无头 Chrome 自动化。 |
| `packages/local-runtime`、`packages/oauth-core`、`packages/mcode-tools-host` | SQLite 持久化、权限与通道桥接、MiniMax OAuth 凭证管理及短期工具令牌租约。 |
| `packages/code-sdk`、`packages/code-sdk-python`、`packages/code-acp` | 官方 TypeScript SDK、Python SDK 与零依赖 ACP `npx` 启动器。 |
| `third_party/pi-mono` 与 `third_party/sandbox-runtime` | Vendored 模型协议/终端基础库，以及带原生完整性校验的跨平台系统沙盒运行时。 |

### 从源码构建

本地开发 MCode 或运行本仓库源码需要 Git、**Node.js 22.19+（22 系列）、24.2+（24 系列）、25 或 26**，以及 **pnpm 9.12.0**。在 Windows 上，请将源码放在本地 NTFS 卷并避开云同步目录；下方预检脚本会在 pnpm 创建 workspace 链接前检查卷类型。

```bash
git clone https://github.com/MiniMax-AI/minimax-code.git
cd minimax-code
node scripts/check-windows-source-location.mjs
pnpm install --frozen-lockfile
pnpm build
pnpm mcode
```

首次构建需要联网，依赖与经过哈希校验的 `mcode-tools` 产物均来自公共 npm。pnpm 配置、系统依赖与更新方式见[源码安装指南](docs/installation.md)。要在其他项目目录中运行本地构建出的 CLI：

```bash
node /absolute/path/to/minimax-code/dist/cli.js
```

本仓库当前源码版本为 **MiniMax Code 0.8.5**（`package.json` 与 `packages/tui/package.json`）。安装已发布的 npm 包与从本仓库构建是两条独立路径，版本号相同不代表构建产物溯源一致，详见[版本与证据基线](docs/open-source-status.md#version-and-evidence-baseline)与[源码边界说明](docs/architecture.md)。

## 卸载

卸载前请先关闭正在运行的 MCode 会话（包括编辑器中的 ACP 集成）。先通过 `command -v mcode`（macOS / Linux / WSL）或 `Get-Command mcode -All`（PowerShell）确认命令所在路径，再展开下方对应的卸载步骤。当前官方安装脚本**不提供卸载参数**。

<details>
<summary><strong>查看脚本安装卸载、npm 全局包卸载与可选用户数据清理步骤</strong></summary>

#### 通过官方脚本安装

以下命令会删除默认安装目录（含启动器、已下载版本及安装器托管的 Node.js 运行时）。若安装时设置了 `MCODE_INSTALL_DIR`，请替换为实际目录。删除前请先检查：早期源码构建曾将用户数据存放在 `~/.minimax-code`，自定义数据目录也可能与安装目录重合，请先备份需要保留的配置和会话。

**macOS / Linux / WSL**

```bash
rm -rf -- "$HOME/.minimax-code"
```

随后从安装器更新过的 shell 配置文件（`~/.zshrc`、`~/.bashrc` / `~/.bash_profile` / `~/.profile` 或 `~/.config/fish/config.fish`）中移除 `# MiniMax Code CLI` 注释及其下一行 PATH 配置（`export PATH="/absolute/install/path/bin:$PATH"`，fish 为 `fish_add_path -g "/absolute/install/path/bin"`），保留其他 PATH 项。若安装时设置了 `MCODE_NO_MODIFY_PATH` 或路径原本已存在，安装器不会写入该行。

**Windows（PowerShell）**

```powershell
Remove-Item -LiteralPath "$env:USERPROFILE\.minimax-code" -Recurse -Force
```

打开“编辑账户的环境变量”，编辑用户 **Path**，仅删除安装目录条目（默认为 `%USERPROFILE%\.minimax-code`，可能显示为展开后的绝对路径）。Windows 安装器修改的是用户 Path 而非 PowerShell 配置文件；设置 `MCODE_NO_MODIFY_PATH` 时会跳过该持久化修改。

#### 通过 npm 安装或从源码构建

全局 npm 安装请使用安装 MCode 时的同一套 npm 与安装前缀卸载：

```bash
npm uninstall -g @minimax-ai/code
```

源码构建请先保存本地修改，再仅删除克隆的仓库目录，详见[更新或移除](docs/installation.md#update-or-remove)。卸载后重新打开终端（编辑器集成终端需完全重启编辑器），再次运行 `command -v mcode` 或 `Get-Command mcode -All` 确认命令已移除。

#### 可选：删除本地用户数据

卸载程序本身会保留独立存储的用户数据。如需一并删除本地登录态、提供方配置、缓存与历史会话，请先按[账号与数据](docs/installation.md#accounts-and-data)核实实际数据目录并做好备份（其他 MCode 安装可能共享该目录）。以下命令仅适用于默认的 `~/.minimax`：

```bash
# macOS / Linux / WSL — 永久删除默认用户数据
rm -rf -- "$HOME/.minimax"
```

```powershell
# Windows — 永久删除默认用户数据
Remove-Item -LiteralPath "$env:USERPROFILE\.minimax" -Recurse -Force
```

命名 profile 使用 `~/.minimax-<profile>`，`MINIMAX_DATA_DIR` 或 `MAVIS_DATA_DIR` 可指定其他路径。请仅删除确认不再需要的具体目录（切勿使用通配符批量删除），并清理自行添加到环境变量或 shell 配置中的 MCode 变量。

</details>

## 文档与贡献

- **使用指南**：[安装与更新](docs/installation.md) · [使用示例](docs/examples.md) · [TUI 更新日志（中文）](packages/tui/CHANGELOG.zh-CN.md) · [TUI 状态栏配置](packages/tui/docs/status-line-config.md)
- **插件与扩展**：[开发一个 Plugin](docs/plugins/README.md) · [Plugin V1 包格式规范](docs/plugins/package-format-v1.md) · [Hook 消息机制](docs/hooks.md)
- **SDK 与 ACP**：[TypeScript SDK](packages/code-sdk/README.md) · [Python SDK](packages/code-sdk-python/README.md) · [ACP 启动器](packages/code-acp/README.md)
- **架构与治理**：[技术报告（arXiv）](https://arxiv.org/abs/2612.13801)（[中文 PDF](docs/MiniMax_Code_Technical_Report_ZH.pdf)） · [全部文档索引](docs/README.md) · [架构与源码边界](docs/architecture.md) · [能力覆盖与隐私边界](docs/tui-capabilities.md) · [贡献指南](CONTRIBUTING.md) · [安全报告策略](SECURITY.md)

项目文档以英文为主，本页为 [英文 README](README.md) 的简体中文镜像译文。

目前仅接受仓库协作者提交代码和文档 Pull Request。如果你不是协作者，但有想法或方案，欢迎先通过 [Issue](https://github.com/MiniMax-AI/minimax-code/issues/new/choose) 交流讨论。提交报告时请移除密钥、账号信息和私人项目内容。

## 桌面版与问题反馈

<a href="https://code.minimax.cn/about" title="下载 MiniMax Code">
  <img src="docs/assets/desktop-download-zh.png" alt="MiniMax Code 桌面版 — 点击下载" width="100%" />
</a>

[下载 macOS 或 Windows 桌面版](https://code.minimax.cn/about) · [报告问题或提问](https://github.com/MiniMax-AI/minimax-code/issues/new/choose)

本仓库同时承接 MiniMax Code 桌面版的问题反馈。公开源码范围涵盖终端 TUI、Headless CLI、双语言 SDK、ACP 及嵌入式本地运行时，不包含桌面客户端界面源码。提交 Issue 时请选择受影响的产品：桌面版问题请注明应用版本、操作系统及「设置 → 通用 → 上传日志」生成的日志上传 ID（如可用）；CLI 问题请注明 `mcode --version`、运行入口与最小复现步骤。报告中请移除凭据和私人项目内容。

## 反馈与联系我们

| 渠道 | 适用场景 |
| --- | --- |
| [GitHub Issues](https://github.com/MiniMax-AI/minimax-code/issues/new/choose) | 公开报告 CLI、SDK、ACP 或桌面版的 Bug、功能建议与使用问题。 |
| [MiniMaxCode@minimax.io](mailto:MiniMaxCode@minimax.io) | 一般反馈与支持咨询。 |
| [security.mcode@minimax.io](mailto:security.mcode@minimax.io) | 私密报告安全漏洞。请发送复现细节与脱敏证据至该邮箱，详见[安全报告指南](SECURITY.md)。 |
| [Discord](https://minimax.io/discord) | 社区交流与讨论。 |
| [飞书反馈群二维码](https://cdn.hailuoai.com/hailuo-video-web/public_assets/minimax_code_feishu_group_url.png) | 中文社区反馈。使用飞书扫码，或在中文版桌面应用的用户菜单 → **联系我们 → 飞书** 中查看二维码。 |

欢迎关注 [@MiniMax_Code 的 X 账号](https://x.com/MiniMax_Code) 获取最新动态。请勿在公开 Issue 或社区群聊中发布漏洞细节、凭据和私人项目内容。

## 引用

如果 MiniMax Code 或三层 Agent 效率框架对你的研究与工程实践有所帮助，欢迎引用我们的技术报告：

```bibtex
@misc{minimaxcode2026harness,
  title={MiniMax Code: Harness Engineering for Agent Efficiency},
  author={{MiniMax Code} and Bowen Mao and Canyu Cai and Chenhao Zhang and Chunfu Zhou and Dian Li and Dongyang Lian and Fanjing Luo and Guang Zheng and Hanyu Wang and Haotian Long and Hezijian Xiao and Honglin Wang and Hongyan Li and Jiachen Yu and Jiahao Zheng and Jue Dong and Junjie Yan and Kewei Li and Li Xiong and Lirui Wang and Minlong Zhou and Peng Yu and Qihua Han and Qiyue Sun and Shijie Xie and Shuangyuan Wang and Sijie Tong and Tao He and Wenhui Gu and Xiaojie Wu and Xiaoyu Que and Xihao Song and Yan Zhang and Yixuan Diao and Yonghong Duan and Yuan He and Yuan Li and Yuping Guo and Yuting Tao and Zhen Wang and Zhixuan Li and Zijie Han},
  year={2026},
  eprint={2612.13801},
  archivePrefix={arXiv},
  primaryClass={cs.SE},
  url={https://arxiv.org/abs/2612.13801}
}
```

## 许可

第一方代码默认采用 [MIT](LICENSE) 许可；文件或子包带有独立许可声明时保留原许可。依赖、媒体资源与 `mcode-tools` 的许可说明详见[第三方声明](THIRD_PARTY_NOTICES.md)与[许可状态](LICENSE-STATUS.md)。
