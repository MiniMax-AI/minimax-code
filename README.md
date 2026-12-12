<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/wordmark-light.svg">
    <img src="docs/assets/wordmark-light.svg" alt="MiniMax Code" width="760">
  </picture>
</p>

<h1 align="center">MiniMax Code</h1>
<p align="center">Open-source agentic coding harness and local runtime — terminal TUI, headless CLI, TypeScript &amp; Python SDKs, ACP server, and the Bunny multi-workline coordinator.</p>
<p align="center">
  <a href="https://code.minimax.io/about"><strong>Download MCode</strong></a> ·
  <a href="#quick-start"><strong>Install CLI</strong></a> ·
  <a href="#technical-report">Technical Report</a> ·
  <a href="#core-capabilities">Capabilities</a> ·
  <a href="#programmatic-surfaces-cli-sdks-and-acp">SDKs &amp; ACP</a> ·
  <a href="#bunny-coordinator-preview">Bunny (Preview)</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>
<p align="center"><strong>English</strong> · <a href="README_ZH.md">简体中文</a></p>
<p align="center">
  <a href="https://code.minimax.io/about"><img src="docs/assets/download.svg" alt="Download MiniMax Code: macOS, Windows, and CLI"></a>
  <a href="https://arxiv.org/abs/2612.13801"><img src="docs/assets/arxiv.svg" alt="arXiv: 2612.13801"></a>
  <img src="docs/assets/source-preview.svg" alt="Source preview">
  <img src="docs/assets/node.svg" alt="Compatibility: Node.js 22.19+, 24.2+, 25, and 26">
  <a href="LICENSE-STATUS.md"><img src="docs/assets/license.svg" alt="First-party default license: MIT"></a>
</p>

**MiniMax Code (`mcode`, v0.8.5)** pairs an interactive terminal coding agent with an in-process agentic runtime. Use it with a MiniMax account / Token Plan or bring your own API key across OpenAI, Anthropic, and Google Gemini protocols—from an interactive terminal, CI pipelines, Node.js and Python applications, or Agent Client Protocol (ACP) editors.

| Pillar | What ships in this repository |
| --- | --- |
| **Bunny Coordinator (Preview)** | Long-lived "AI Chief" main conversation backed by a SQLite working-state ledger, segment compaction, parallel **Spaces** (`/space`), delegated **Assignments**, and a deliverable browser (`/library`). |
| **PTC & Context Engineering** | Default-on QuickJS WebAssembly tool orchestration (`run_code`), session `store` / `load`, reusable scripts, and cache-friendly auto-compaction that preserves working commands and dead ends. |
| **Multi-Surface Runtime** | Interactive terminal TUI (`mcode`), headless CI runner (`mcode exec` & `exec review`), official [TypeScript](packages/code-sdk/README.md) & [Python](packages/code-sdk-python/README.md) SDKs, and [ACP](packages/code-acp/README.md) editor server. |
| **Open Models, MCP & Sandbox** | MiniMax Token Plan or 4-protocol BYOK (OpenAI, Anthropic, Gemini), multimodal media budgeting, remote MCP OAuth + `tool_search`, Plugin V1 + Hooks, headless Chrome `run_script`, and OS sandboxing. |

<p align="center"><a href="https://arxiv.org/abs/2612.13801">Read the Technical Report on arXiv →</a> · <a href="docs/architecture.md">Explore the runtime architecture →</a> · <a href="packages/tui/CHANGELOG.md">What's new in 0.8.5 →</a> · <a href="docs/demo.md">Watch recorded demos →</a></p>

## Technical Report

**MiniMax Code: Harness Engineering for Agent Efficiency** — [arXiv:2612.13801](https://arxiv.org/abs/2612.13801) · [arXiv PDF](https://arxiv.org/pdf/2612.13801) · [GitHub PDF](docs/MiniMax_Code_Technical_Report.pdf) · [简体中文 PDF](docs/MiniMax_Code_Technical_Report_ZH.pdf)

Agent harnesses are often dismissed as thin wrappers around a model, yet running the same M4 checkpoint across eight mainstream coding harnesses on 230 tasks shows that while top-tier scores converge, per-task token cost varies nearly threefold. Because an agent that saves compute by exhausting its user merely shifts the bill into a human attention tax, we formulate whole-system efficiency—accepted work per unit of scarce resource under a non-inferiority quality gate—across three human-centered layers: *Token Efficiency* (eliminating quadratic context re-reading), *Attention Efficiency* (freeing developers from multi-window supervision via asymmetric model coordination), and *Leverage Efficiency* (packaging proven workflows into reusable skills, plugins, and Mini Apps that compound across tasks). Engineered across all three layers, MiniMax Code stands on the Pareto frontier—matching Claude Code's frontier quality using **57% fewer tokens** (less than half the token cost per task), with no harness scoring higher on fewer tokens—and is open-sourced under the MIT license.

![Whole-system efficiency in MiniMax Code: three-layer agent efficiency and eight-harness Pareto frontier on 230 tasks](docs/assets/technical-report-overview.png)

## Core capabilities

### Agentic harness & Programmatic Tool Calling (PTC)

- **Default-on QuickJS tool orchestration (`run_code`)**: Instead of round-tripping one tool call per turn, the agent writes sandboxed JavaScript programs in an embedded QuickJS WebAssembly worker to batch parallel `read`, `grep`, `glob`, and `web_fetch` calls, filter large outputs locally, and return compact structured results into model context. Optional session-local `store` / `load` (`beta.ptcStore`) and reusable scripts (`beta.ptcScripts`) keep multi-step state out of prompt history; pass `--no-ptc` for direct tool calls.
- **Cache-friendly context engineering**: Token-budgeted auto-compaction (`compactionTriggerAt`, dedicated `compaction.model`, and BYOK prompt-cache prefix reuse) summarizes long trajectories while retaining copy-ready commands and ruled-out dead ends. Inspect and reshape history anytime with `/context`, `/compact`, `/fork`, and `/rewind`.
- **Resilient long-horizon turns**: Unified retry budgets honor `Retry-After` and rate-limit reset headers, recover interrupted streams, detect repetition loops, and automatically retry turns that exhaust output budgets during reasoning.

### Multi-agent execution, side questions & Bunny coordinator

- **Subagents & 24-hour background work**: Delegate bounded exploration, implementation, or verification to built-in (`explore`, `worker`, `verifier`), custom, or Plugin-defined subagents. Run background shell commands with `timeout_ms` up to 24 hours (`86400000` ms) and inspect live progress via `/tasks`.
- **Concurrent side questions (`/btw`)**: Ask a side question from the latest committed session boundary while a long turn is still running—available in both the interactive TUI (`/btw`) and ACP editors (`mcode/session/btw`) without interrupting or polluting the main conversation.
- **Plan, Review & Autonomous Goal Mode**: Toggle Plan Mode (`Shift+Tab` / `/plan`, full view via `Ctrl+O`), audit local diffs with `/review` or `mcode exec review`, run bounded multi-turn objectives with `/goal` token budgets, and pair an optional second model for architectural checks in source/test builds (`/advisor` / `--advisor`).
- **Bunny coordinator (Preview)**: Open-sourced multi-workline AI Chief runtime (`packages/local-runtime-v2/src/service/bunny`) featuring a persistent SQLite working-state ledger, segment compaction, **Spaces** worklines (`/space`), delegated **Assignments**, and a delivered-artifact browser (`/library`).

### Open model ecosystem, multimodal inputs & extensibility

- **MiniMax account or 4-protocol BYOK**: Sign in with a MiniMax account (`cn` or `global`), or connect third-party and self-hosted endpoints speaking `anthropic-messages`, `openai-completions`, `openai-responses`, or native `google-generative-ai` (Gemini), with multi-key rotation (`options.apiKeys`) and custom relay headers.
- **Multimodal & media budgeting**: Process images, PDFs, audio, and video on models that declare support, backed by unified `requestMedia` encoding limits and automatic oversized-request (HTTP 413) fallback recovery, plus `mcode-tools` media and managed connectors.
- **Remote MCP OAuth & progressive tool disclosure**: Authorize OAuth-protected MCP servers via `/mcp` or `mcode mcp login <name>` (including `--project` `.mcp.json` servers, local `--plugin` servers, and `--no-browser` URL paste-back over SSH). Catalogs exceeding 64 MCP tools load schemas on demand through `tool_search`.
- **Plugin V1, Hooks & OS sandboxing**: Extend MCode with official Marketplace or local Plugins ([Plugin V1 specification](docs/plugins/package-format-v1.md), public JSON Schemas, and `pnpm check:plugin`), synchronous lifecycle [Hooks](docs/hooks.md), controlled-tab headless Chrome automation (`run_script`), recoverable trash-delete guardrails, and native OS sandboxing (`third_party/sandbox-runtime`).

Account features, updates, feedback, and bounded diagnostics are also included. Managed services require network access and account authorization; see [capabilities and service boundaries](docs/tui-capabilities.md).

## Programmatic surfaces: CLI, SDKs, and ACP

Every surface drives the same local runtime and persisted session store (`~/.minimax` by default, or `~/.minimax-<name>` with `--profile <name>` / `MINIMAX_PROFILE`).

| Surface | Entry point | Best for |
| --- | --- | --- |
| **Interactive TUI** | `mcode [prompt]` | Daily terminal coding, plan/diff review, interactive permissions, `/btw`, and session management. |
| **Headless CLI** | `mcode exec [prompt]` | CI pipelines, shell automation, structured `--output-schema` runs, and batch evaluations. |
| **Headless Diff Review** | `mcode exec review` | Automated code review of staged, unstaged, and untracked local changes. |
| **TypeScript SDK** | [@minimax-ai/code-sdk](packages/code-sdk/README.md) | Embed `mcode` in Node.js services, CI bots, or orchestrators with zero runtime dependencies. |
| **Python SDK** | [minimax-code-sdk](packages/code-sdk-python/README.md) | Drive multi-turn async (`MCode`) or blocking (`SyncMCode`) threads from Python 3.10+ workflows. |
| **ACP Server** | `mcode acp` / [@minimax-ai/code-acp](packages/code-acp/README.md) | Connect editors and clients supporting Agent Client Protocol (Zed, JetBrains, Neovim, and others). |

<details>
<summary><strong>TypeScript SDK example</strong> (<code>npm install @minimax-ai/code-sdk</code>)</summary>

```ts
import { MCode } from "@minimax-ai/code-sdk";

const mcode = new MCode();
const thread = mcode.startThread({
  cwd: "/path/to/repo",
  permission: "smart",
});

const turn = await thread.run("Diagnose and fix the failing test suite", {
  files: ["./ci.log"],
  timeoutMs: 10 * 60_000,
});
console.log(thread.id, turn.finalResponse, turn.usage);
```

See [packages/code-sdk/README.md](packages/code-sdk/README.md) for streaming (`runStreamed`), thread resumption (`resumeThread`), and CLI binary resolution.

</details>

<details>
<summary><strong>Python SDK example</strong> (<code>pip install minimax-code-sdk</code> or <code>uv add minimax-code-sdk</code>)</summary>

```python
import asyncio
from minimax_code import MCode, ThreadOptions


async def main() -> None:
    client = MCode()
    thread = client.start_thread(ThreadOptions(cwd=".", permission="smart"))

    turn = await thread.run("Summarize this repository in one sentence.")
    print(turn.final_response, turn.usage)

    # Resume the same workspace session later by thread.id
    resumed = client.resume_thread(thread.id, ThreadOptions(cwd="."))
    print((await resumed.run("List its top-level packages.")).final_response)


asyncio.run(main())
```

A synchronous `SyncMCode` client and `run_streamed()` async generator are also included; see [packages/code-sdk-python/README.md](packages/code-sdk-python/README.md).

</details>

<details>
<summary><strong>Headless CLI &amp; ACP launcher examples</strong></summary>

```bash
# Headless JSON streaming or schema-constrained output in CI
mcode exec --cwd /path/to/repo --permission smart --output-format stream-json "Fix lint errors"

# Automated review of uncommitted workspace changes
mcode exec review --cwd /path/to/repo -o review-report.md

# Zero-dependency ACP launcher (answers ACP initialize immediately while reusing or bootstrapping mcode)
npx -y @minimax-ai/code-acp@latest acp
```

`mcode acp` supports `--profile <name>`, `contextWindow` configuration and usage reporting, structured `models` catalogs with `session/set_model`, and concurrent `mcode/session/btw` side questions.

</details>

## Quick start

### 1. Install MCode

> Looking for the desktop app? **[Download MiniMax Code for macOS or Windows →](https://code.minimax.io/about)** (see [Desktop app and support](#desktop-app-and-support)).

Use the official installer for your platform. It installs the latest CLI, prepares a compatible Node.js runtime when needed, and does not require `sudo` or administrator privileges. Alpine / musl Linux is not supported by the one-command installer.

**macOS / Linux / WSL**

```bash
curl -fsSL https://filecdn.minimax.chat/public/install.sh | bash
```

**Windows (PowerShell)**

```powershell
irm https://filecdn.minimax.chat/public/install.ps1 | iex
```

The scripts install into `~/.minimax-code` on macOS / Linux / WSL and `%USERPROFILE%\.minimax-code` on Windows. The launchers are `bin/mcode` and `bin/mcode-tools` on POSIX, or `mcode.cmd` / `mcode.ps1` and `mcode-tools.cmd` / `mcode-tools.ps1` on Windows. Set `MCODE_INSTALL_DIR` before installation to choose a different location. See [Uninstall](#uninstall) to remove the CLI.

**npm** — if you already have **Node.js 22.19+ (22.x), 24.2+ (24.x), 25, or 26**:

```bash
npm install -g @minimax-ai/code@latest --registry=https://registry.npmjs.org/ --ignore-scripts=false --include=optional --allow-scripts=@minimax-ai/code,better-sqlite3
```

The npm command uses the public registry, includes the optional SQLite dependency, and permits the package and SQLite installation scripts. See the [installation guide](docs/installation.md) for version pinning and Node.js compatibility.

Reopen your terminal and verify the installation:

```bash
mcode --version
mcode --help
```

See the official [quick start](https://agent.minimax.io/docs/cli/quick-start), [features](https://agent.minimax.io/docs/cli/features), and [troubleshooting](https://agent.minimax.io/docs/cli/faq).

### 2. Sign in or bring your own API key

For a mainland China account:

```bash
mcode login
```

For a Global account:

```bash
mcode login --region global
```

Complete sign-in in your browser, then open `mcode` and use `/status` to check your account, `/provider` to manage credentials, and `/model` to switch models or thinking effort. Run `mcode logout` to sign out.

Token Plan requires an account with available credits. Builds from this repository and the published npm CLI `@minimax-ai/code@0.8.5` default to `~/.minimax` for user data (or `~/.minimax-<profile>` when `--profile <profile>` or `MINIMAX_PROFILE` is selected). `MINIMAX_DATA_DIR` or `MAVIS_DATA_DIR` can override the data directory. The installer's `~/.minimax-code` installation directory is separate from user data. See [Accounts and data](docs/installation.md#accounts-and-data) before locating or removing configuration and sessions.

<details>
<summary><strong>Use your own API key (BYOK: OpenAI, Anthropic, or Google Gemini)</strong></summary>

BYOK does not require a MiniMax login. Set `MCODE_PROVIDER_API_KEY` in your current shell, then add a provider. Replace the example URL, API format, and model name with your provider's values:

```bash
mcode provider add --name my-provider --base-url https://example.com/v1 \
  --api-format openai-completions --model my-model \
  --api-key-env MCODE_PROVIDER_API_KEY --use
mcode
```

Supported `--api-format` protocols: `openai-completions`, `openai-responses`, `anthropic-messages`, and `google-generative-ai`.

`--use` tests the first listed model before saving and selecting it; a failed connection test saves nothing. Omit `--use` to save without testing or changing the default model. For custom or local models, add `--context-limit 32768 --output-limit 4096` (positive safe integers applied to every repeated `--model`) and `--support-image` when applicable. Inspect configured limits with `mcode provider list --json`. See the [model examples](docs/examples.md#2-choose-your-own-model) for environment setup, connection checks, and single-run `--model` overrides.

Providers added this way are stored under `custom_provider` in the active profile's `config.yaml` (including optional multi-key rotation via `options.apiKeys`), while `minimax_api` stays reserved for the official MiniMax API. Relays requiring `Authorization: Bearer` on an Anthropic-compatible endpoint can configure custom headers in `config.yaml`; see [Third-party relays and custom auth headers](docs/examples.md#third-party-relays-and-custom-auth-headers).

</details>

### 3. Work in your project

Open any repository and launch the interactive TUI, or pass an initial task directly:

```bash
cd /path/to/your/project
mcode "Find a failing test, fix the implementation, and run the relevant tests."
```

Run `mcode init .` to analyze the codebase and generate project guidance in `AGENTS.md`. Resume work later with `mcode --continue` (latest workspace session) or `mcode --session` (interactive picker).

| Action | Shortcut / Command |
| --- | --- |
| Send a message or steer the running turn | `Enter` (or `/steer <message>`) |
| Queue a follow-up while a turn is running | `Alt+Enter` |
| Ask a concurrent side question without interrupting | `/btw <question>` |
| Reference a workspace file or directory | `@` |
| Toggle Plan Mode / review full plan | `Shift+Tab` (`Ctrl+O` in Plan Review) |
| Switch permission modes (`ask`, `auto`, `full`) | `Alt+M` (or `/permission`) |
| Review local git changes / manage Goal or Tasks | `/review` · `/goal` · `/tasks` |
| Inspect context, compact, fork, or rewind history | `/context` · `/compact` · `/fork` · `/rewind` |
| Manage models, MCP servers, plugins, and preferences | `/model` · `/mcp` · `/plugins` · `/settings` |
| Interrupt a running task or close a panel | `Esc` |

<details>
<summary><strong>Lightweight conversational mode &amp; interactive starter examples</strong></summary>

**Lightweight conversations (`--mode lightweight`)**: For quick Q&A without workspace context or tool schemas, start a new root session with `mcode --mode lightweight "Explain how DNS caching works."` or `mcode exec --mode lightweight "Summarize the CAP theorem."` Lightweight mode omits workspace instructions, Skills, memory blocks, MCP schemas, and local file tools. Session mode is fixed at creation (cannot combine with `--session` or `--continue`; subagents, `/compact`, and ACP remain standard).

**Hands-on Pocket Pet example**: Build a zero-dependency browser focus companion in two prompts:

[![Pocket Pet: from a blinking face to a working focus companion](docs/assets/pocket-pet-demo.png)](docs/demo.md)

```bash
git clone https://github.com/MiniMax-AI/minimax-code.git
cd minimax-code
node examples/pocket-pet/setup.mjs ../my-pocket-pet
cd ../my-pocket-pet && node serve.mjs
```

Open `http://127.0.0.1:4173` (or preview the finished app directly from this checkout with `node examples/pocket-pet/serve.mjs finished` and `?demo=1`). Asking the CLI to edit code requires a MiniMax account with available credits or a compatible BYOK API; model calls may incur charges.

[Pocket Pet walkthrough](examples/pocket-pet) · [Recorded demos](docs/demo.md) · [Small code-repair example](examples/clamp) · [Models, search, and MCP examples](docs/examples.md)

</details>

## Bunny coordinator (Preview)

Version `0.8.5` open-sources **Bunny**, MiniMax Code's long-horizon coordinator agent ("AI Chief") inside `packages/local-runtime-v2/src/service/bunny` and `packages/tui/src/tui/features/bunny`. Rather than scattering context across isolated chat threads, Bunny maintains one continuous main conversation backed by:

- **Working-state ledger & segment compaction**: Persists spaces, active objectives, and task state in a dedicated SQLite store (`bunny-store`) while compacting older conversation segments in place.
- **Spaces & delegated Assignments**: Organizes parallel workstreams into Spaces, dispatches long-running implementation tasks in the background, and verifies deliverables with read-only helper subagents (`explore` and `verifier`).
- **Dedicated TUI workflow**: Switch or clear the active workline with `/space [query | clear]`, browse delivered files and jump to the producing task session with `/library`, inspect running tasks via `/tasks`, and start a fresh conversation segment in place with `/new-bunny [message]`.

**Trying Bunny**: In public production releases, Bunny is currently gated behind account rollout policy (`prod` builds default to off until enabled by policy, and the `--bunny` CLI flag is reserved for internal distribution builds). When running a source build from this repository—or an environment where `bunny.enabled: true` is active in `config.yaml`—opt into Bunny's main conversation in the interactive TUI with:

```bash
MCODE_TUI_DEFAULT_AGENT=bunny pnpm mcode
```

## Architecture and source build

`TUI / exec / ACP → CliService → Local Applications → Session / Turn / Bunny / Agent Services → Pi / Model Providers / Sandboxed Tools`

| Path | Role in this distribution |
| --- | --- |
| `packages/tui` | Interactive terminal UI, headless `mcode exec` / `exec review`, and `mcode acp` server. |
| `packages/local-runtime-v2` | In-process session, queue, turn, compaction, memory, and Bunny coordinator services. |
| `packages/harness` & `packages/agent-core` | Agent execution loop, prompt assembly, token accounting, cache breakpoints, and stream recovery. |
| `packages/agent-modules/*` | Modular runtime capabilities: `context-manager`, `mcp`, `permission`, `plugin-hooks`, `skills`, `goal`, `cron`, `background-task`, `runaway-guard`, `system-reminder`, `session-report`, `conversation-contract`. |
| `packages/agent-tools` & `packages/browser-core` | File/search/bash tools, QuickJS PTC `run_code` sandbox host, and controlled-tab headless Chrome automation. |
| `packages/local-runtime`, `packages/oauth-core`, `packages/mcode-tools-host` | SQLite storage, permissions, channel bridges, MiniMax OAuth profiles, and short-lived tool token leases. |
| `packages/code-sdk`, `packages/code-sdk-python`, `packages/code-acp` | Official TypeScript SDK, Python SDK, and zero-dependency ACP `npx` bootstrapper. |
| `third_party/pi-mono` & `third_party/sandbox-runtime` | Vendored model/TUI foundation and cross-platform OS sandbox runtime with native integrity checks. |

### Build from source

To develop MCode or run this checkout directly, install Git, **Node.js 22.19+ (22.x), 24.2+ (24.x), 25, or 26**, and **pnpm 9.12.0**. On Windows, keep the checkout on a local NTFS volume outside cloud-synced folders; the preflight script below checks the volume before pnpm creates workspace links.

```bash
git clone https://github.com/MiniMax-AI/minimax-code.git
cd minimax-code
node scripts/check-windows-source-location.mjs
pnpm install --frozen-lockfile
pnpm build
pnpm mcode
```

The first build requires internet access to fetch public npm dependencies and the integrity-checked `mcode-tools` bundle. See the [source installation guide](docs/installation.md) for pnpm setup, system dependencies, and updates. To run your built CLI inside another project:

```bash
node /absolute/path/to/minimax-code/dist/cli.js
```

This repository tracks **MiniMax Code 0.8.5** (`package.json` and `packages/tui/package.json`). Installing the published npm package and building from source are separate paths; matching version strings do not prove identical build provenance. See [source status and evidence baseline](docs/open-source-status.md#version-and-evidence-baseline) and [architecture boundaries](docs/architecture.md).

## Uninstall

Close running MCode sessions (including editor ACP integrations) before uninstalling. Locate the active binary first with `command -v mcode` (macOS / Linux / WSL) or `Get-Command mcode -All` (PowerShell), then expand the matching installation method below. The current official install scripts do **not** provide an uninstall flag.

<details>
<summary><strong>Remove an official script installation, npm global package, or optional user data</strong></summary>

#### Installed with the official script

The commands below remove the default installation directory, including launchers, downloaded releases, and any installer-managed Node.js runtime. Substitute `MCODE_INSTALL_DIR` if you used a custom path. Inspect the directory first: early source builds stored user data under `~/.minimax-code`, and a custom data directory can overlap the installation. Back up any configuration or sessions you want to keep before deleting it.

**macOS / Linux / WSL**

```bash
rm -rf -- "$HOME/.minimax-code"
```

Remove the `# MiniMax Code CLI` comment and the following PATH line (`export PATH="/absolute/install/path/bin:$PATH"`, or `fish_add_path -g "/absolute/install/path/bin"` for fish) from the shell profile the installer updated (`~/.zshrc`, `~/.bashrc` / `~/.bash_profile` / `~/.profile`, or `~/.config/fish/config.fish`). Preserve unrelated PATH entries. The installer skips this edit when `MCODE_NO_MODIFY_PATH` was set or the path was already present.

**Windows (PowerShell)**

```powershell
Remove-Item -LiteralPath "$env:USERPROFILE\.minimax-code" -Recurse -Force
```

Open **Edit environment variables for your account**, edit the user **Path**, and remove only the installation directory entry (default `%USERPROFILE%\.minimax-code`, which may appear expanded). The Windows installer updates user Path rather than your PowerShell profile; `MCODE_NO_MODIFY_PATH` skips that persistent update.

#### Installed with npm or built from source

Use the same npm installation/prefix you used to install MCode:

```bash
npm uninstall -g @minimax-ai/code
```

For a source checkout, save your work and remove only the directory you cloned; see [Update or remove](docs/installation.md#update-or-remove). Reopen your terminal (fully restart editors for integrated terminals) and re-run `command -v mcode` or `Get-Command mcode -All` to confirm removal.

#### Optional: delete local user data

Uninstalling the CLI leaves separately stored user data in place. Confirm your active data directory via [Accounts and data](docs/installation.md#accounts-and-data) and back up anything you need—other MCode installations may share it. For the default `~/.minimax` directory only:

```bash
# macOS / Linux / WSL — permanently deletes default user data
rm -rf -- "$HOME/.minimax"
```

```powershell
# Windows — permanently deletes default user data
Remove-Item -LiteralPath "$env:USERPROFILE\.minimax" -Recurse -Force
```

Named profiles use `~/.minimax-<profile>`, and `MINIMAX_DATA_DIR` / `MAVIS_DATA_DIR` select custom paths. Delete only specific directories you intend to discard (never use wildcards), and remove any MCode environment variables you added to shell profiles.

</details>

## Documentation and contributing

- **Guides**: [Installation and updates](docs/installation.md) · [Examples](docs/examples.md) · [TUI changelog](packages/tui/CHANGELOG.md) · [TUI status line](packages/tui/docs/status-line-config.md)
- **Extensibility**: [Authoring a Plugin](docs/plugins/README.md) · [Plugin V1 package format](docs/plugins/package-format-v1.md) · [Hook messages](docs/hooks.md)
- **SDKs & ACP**: [TypeScript SDK](packages/code-sdk/README.md) · [Python SDK](packages/code-sdk-python/README.md) · [ACP launcher](packages/code-acp/README.md)
- **Project & governance**: [Technical Report (arXiv)](https://arxiv.org/abs/2612.13801) ([PDF](docs/MiniMax_Code_Technical_Report.pdf)) · [All documentation](docs/README.md) · [Architecture](docs/architecture.md) · [Capabilities & privacy boundaries](docs/tui-capabilities.md) · [Contributor guide](CONTRIBUTING.md) · [Security policy](SECURITY.md)

English is the primary documentation language. The [Simplified Chinese README](README_ZH.md) mirrors this page.

For now, code and documentation pull requests are accepted only from repository collaborators. If you are not a collaborator but have an idea or proposal, please [open an issue](https://github.com/MiniMax-AI/minimax-code/issues/new/choose) so we can discuss it. Remove secrets, account details, and private project content from reports.

## Desktop app and support

<a href="https://code.minimax.io/about" title="Download MiniMax Code">
  <img src="docs/assets/desktop-download-en.png" alt="MiniMax Code desktop app — click to download" width="100%" />
</a>

[Download for macOS or Windows](https://code.minimax.io/about) · [Report a problem or ask a question](https://github.com/MiniMax-AI/minimax-code/issues/new/choose)

This repository also hosts issue reporting for the MiniMax Code desktop app. The published source covers the terminal TUI, headless CLI, SDKs, ACP, and embedded local runtime; it does not include the desktop application's UI source. Select the affected product when filing an issue. For a desktop bug, include the app version, operating system, and a log upload ID if available from **Settings → General → Upload logs**. For a CLI bug, include `mcode --version`, your entry surface, and a minimal reproduction. Remove credentials and private project content from reports.

## Feedback and contact

| Channel | Use it for |
| --- | --- |
| [GitHub Issues](https://github.com/MiniMax-AI/minimax-code/issues/new/choose) | Public bug reports, feature requests, and questions about the CLI, SDKs, ACP, or desktop app. |
| [MiniMaxCode@minimax.io](mailto:MiniMaxCode@minimax.io) | General feedback and support inquiries. |
| [security.mcode@minimax.io](mailto:security.mcode@minimax.io) | Private vulnerability reports. Send reproduction details and redacted evidence here; see [Security](SECURITY.md). |
| [Discord](https://minimax.io/discord) | Community discussion and feedback. |
| [Feishu feedback group QR code](https://cdn.hailuoai.com/hailuo-video-web/public_assets/minimax_code_feishu_group_url.png) | Chinese-language community feedback. Scan with Feishu, or find the QR code in the Chinese desktop app under the user menu → **Contact us → Feishu**. |

Follow [@MiniMax_Code on X](https://x.com/MiniMax_Code) for updates. Keep vulnerability details, credentials, and private project content out of public issues and community chats.

## Citation

If you find MiniMax Code or our harness efficiency framework useful in your research or engineering work, please cite our technical report:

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

## License

First-party code defaults to [MIT](LICENSE). Existing file-level and package-level licenses remain in place. See [third-party notices](THIRD_PARTY_NOTICES.md) and [license status](LICENSE-STATUS.md) for dependencies, assets, and `mcode-tools`.
