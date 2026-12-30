# MCode TUI Changelog

This changelog covers important changes that directly affect MCode TUI users. It includes:

- Features, interactions, display, compatibility, installation, and updates in the TUI itself.
- Shared Runtime, Agent, Tool, and Skill changes that alter TUI behavior.

Internal refactors, test-only changes, and changes limited to other product surfaces are excluded.

## 0.9.4 · 2026-12-30

### Added

- User-added third-party Plugin marketplaces (`/plugins` and `mcode plugin marketplace` for adding,
  browsing, installing, updating, and auto-syncing external plugin sources) and the `review-link`
  status-line item (showing the current branch's open GitHub PR or GitLab MR with live status
  coloring) are now available across all public and internal distributions.

### Improved

- `/checkin` now directs users to claim daily check-in Credits in MiniMax Code Desktop or on the
  region-appropriate web portal instead of running terminal-side reward claims.
- Reduced Bunny mode (`mcode --bunny`) and Local Runtime main-thread latency and startup overhead:
  briefing generation and context compaction skip decoding final-turn messages for closed tasks and
  pin the single-turn covering index, main-conversation turn settlement restores externalized `.zst`
  tool outputs on demand while yielding to the event loop in batches, orphaned tool-result shard
  sweeps now run post-ready on a read-only SQLite worker (refreshing `mtime` on live shards, merging
  per-pass table scans, and applying a 24-hour cooldown), and legacy database startup compaction
  verifies SHA-256 digests asynchronously.

### Fixed

- Blocked background task-delivery wakeups and retries against individually disabled BYOK custom
  models or model-access extension models, capped repeated background Plugin MCP discovery retries
  at five backoff attempts, tightened shutdown drain timeouts, and relaxed the Windows Job Host pipe
  command timeout under brief main-thread load.
- Added dual-watermark (`schema_version` and `min_compatible_version`) compatibility checks for
  `bunny.sqlite` so additive schema migrations applied by a newer `mcode` CLI no longer block an
  older Desktop build sharing the same data directory from opening Bunny, while surfacing explicit
  upgrade guidance when a breaking schema version is encountered.
- Hardened Bunny task orchestration and proactive briefings: local Worker tasks now immediately
  preempt in-flight streaming model calls before visible output when receiving `assignment_send`
  follow-ups; background command and subagent completion gates no longer stall on lost subagents
  after restarts, cascade-cancel pending scheduled reminders on manual stop, and report readable
  failures when local disk space is exhausted; refined local external-assistant dispatch gates,
  plain-text reply verification, `executor` versus `model`/`effort` conflict checks, and bridge
  error classification; and prevented stopped daily briefings from re-triggering on return,
  duplicate return-briefing summaries after daily briefings, or whitespace-only attachment turns and
  single-item errors from blocking scheduled session archival.

## 0.9.3 · 2026-12-28

### Added

- Bunny mode (`mcode --bunny`) now supports proactive progress briefings, idle background scans with
  reusable workflow distillation, external assistant delegation via ACP plugins, and clearer
  reporting when delegated subtasks finish with empty or interrupted rounds.

### Improved

- The `advisor` tool now accepts an optional `question` parameter to focus consultations on a
  specific decision, reduces missed follow-up consultations across multi-turn sessions, and returns
  a single-sentence confirmation when work is already on track instead of repeating satisfied
  requirements.
- Trimmed resident system-prompt, tool-schema, and Bunny main-conversation context overhead
  (avoiding re-injecting unchanged ledgers, stale entries, or inactive matters and loading
  infrequent tools on demand), fixed memory tag parsing and profile summary truncation, and reported
  installed plugin upgrades and failures during `/plugins` and `mcode plugin marketplace` refreshes.

### Fixed

- Deferred committing Google and Gemini streaming `functionCall` blocks until finish-reason
  validation succeeds, classified `MALFORMED_RESPONSE` as a retryable stream interruption while
  keeping deterministic tool or safety stops non-retryable and guarding multi-key BYOK leases and
  buffered stream idle watchdogs, fixed `mcode acp`, `mcode exec`, and `app-server` aborting without
  retries when upstream sockets drop mid-thinking (preserving token usage accounting across
  retries), and broadened transient HTTP/2, QUIC, and chunked-stream disconnect retry coverage.
- Distinguished `/checkin` subscription-eligibility rejections from network errors, added inline
  Plan review markdown and multi-select `ask_user` permission fallbacks in `mcode acp` when hosts
  omit optional `plan` or `elicitation.form` capabilities, added version-manager (`mise`, `nvm`,
  `fnm`, `asdf`, `volta`) Node upgrade fallback and `mcode update` toolchain self-healing when a
  pruned Node version directory is encountered, and fixed CJK `、` bare-URL autolink boundaries,
  narrow-column CJK/emoji wrapping, deep LaTeX recursion limits, and 1 MiB bracketed-paste bounds.
- Prevented multi-matter workspace mirror reconciliation, startup recovery bursts, and oversized
  session scans from blocking Local Runtime readiness or spiking memory, added preflight
  model-config validation and unrecoverable-error circuit breaking for background memory scans, and
  fixed Bunny OAuth custom-model background briefing refreshes, stop-then-resend deadlocks, stale
  state carry-over across continuation windows, and unread finished subagents swallowing task
  reports.
- Hardened protected-path checks against Windows backslash, string-escape, `path.join`, and
  home-relative comma-continuation bypasses, prevented `PreToolUse` hooks from auto-approving
  actions that require human confirmation, updated bundled `undici` (`8.14.1`) and `cross-spawn`
  (`7.1.2`), and isolated the TUI bundle dependency closure.

## 0.9.2 · 2026-12-22

### Improved

- Refined TUI agent instructions for automatic context compaction continuation, concise
  phase-boundary progress updates, and end-to-end verification before turn completion, avoiding
  redundant confirmation prompts on reversible local actions or ending turns on unexecuted plans.
- Reduced per-turn system-reminder overhead and froze the enabled plugin subagent roster per
  compaction window (emitting a one-time update only when enabled plugin subagents change and
  summarizing whole-group MCP server, Plugin Skill, and Computer Use availability changes),
  improving prompt cache stability in long sessions.

### Fixed

- Direct MiniMax API Key (`minimax_api`) routes now omit the managed-only `default` reasoning effort
  option so model catalogs and requests use only concrete effort levels supported by the Open
  Platform API, and auxiliary session-title, review, and text-completion calls now apply the same
  provider payload sanitization as main conversation turns.
- Removed retired `mavis im` terminal command instructions from the built-in `lark-tools` and
  `im-routing` Skills (clarifying terminal `lark-cli config init` setup versus Desktop IM channel
  bindings and `listIMBots` / `access-control.yaml` inspection) and added `mavis im` detection to
  legacy memory notices.

## 0.9.1 · 2026-12-21

### Added

- `task_output` now accepts `task_ids` (up to 32 tasks) to wait on multiple background tasks at once
  until all finish or `wait_ms` elapses (up to 30 seconds), returning per-task status metadata and
  output byte counts with built-in protection against no-progress polling loops in PTC `run_code`.

### Fixed

- In PTC mode, direct top-level calls to tools grouped under `run_code` are now rejected immediately
  with guidance to call them inside `run_code`, avoiding unexpected permission prompts, and
  background-task completion notices are deduplicated once full terminal output reaches committed
  conversation history.
- In Bunny mode (`mcode --bunny`), helper `verifier` subagents launched from the main conversation
  now always run asynchronously in the background (ignoring `run_in_background: false`) so
  verification never blocks the main conversation.
- Capped local metrics batch sizes and shutdown flush timeouts (2 seconds) while expiring stale
  carry-over slices, preventing timeout retry amplification on high-latency networks and exit delays
  when quitting offline.

## 0.9.0 · 2026-12-21

### Added

- Workspace `.mcp.json` servers now require per-profile local approval tied to their configuration
  digest (command or URL and referenced environment variables) before connecting, re-prompting
  automatically when `.mcp.json` changes and blocking plaintext remote HTTP and private-network
  redirects. Manage project MCP approvals interactively in `/mcp` or from the CLI with
  `mcode mcp list`, `mcode mcp approve <name> [--project <dir>] [--yes]`, and `mcode mcp revoke`
  (alias `deny`).
- Added a **Subagent concurrency limit** preference under `/settings` (`←`/`→` to step or `Enter` to
  type a positive integer, default `4`), updating `subagent.maxConcurrentPerSession` in
  `config.yaml` and taking effect immediately in the current TUI process.
- `mcode acp` now accepts `--config <path>` to load an explicit Runtime configuration file for that
  process without changing the active profile data directory or letting background catalog refreshes
  rewrite the file.
- Proactive advisor reviews (`advisor.mode: proactive`) now support time-based scheduling
  (`advisor.reviewSchedule: time` with `advisor.reviewIntervalMs`, default 4 minutes) in addition to
  step-based intervals, plus configurable per-consultation timeouts via `advisor.timeoutMs` (default
  5 minutes). Subagent definitions also support `modelMode: follow` to always follow the parent
  Session's active model.
- PTC `run_code` now accepts a top-level `inputs` map for multi-line strings and scripts without
  nested escaping, adds pre-execution static checks, source-framed syntax diagnostics, and elapsed
  timing on slow calls, and lets foreground `tools.bash` calls extend remaining program time within
  limits or hand off seamlessly to background execution at the foreground deadline.

### Improved

- Standardized the temporary side-chat command on `/side [question]` while keeping `/btw` as an
  alias, preserved transcript cache prefixes when promoting or exiting a side chat, and reused
  unexpired official File API media uploads across forked sessions and side chats with a 7-day cache
  lifetime aligned to server retention.
- Eliminated per-frame transcript serialization and streaming event backpressure in long sessions,
  evicting scrolled-off thinking and tool details and resetting output-rate sampling after in-turn
  compaction; conversations containing `show_widget` visualizations now render as clean title and
  summary cards in the terminal instead of raw HTML markup.
- Manual `/compact` runs can now be cancelled mid-flight with `Esc` / interrupt to restore the
  active session cleanly, and managed LLM and `count_tokens` requests now enable gzip compression by
  default with automatic fallback on HTTP `415`.

### Fixed

- Fixed a status-line idle gap between a Turn finishing and a completed background subagent or Bash
  task delivering its wake-up notification, prevented scheduled tasks from being dropped when the
  target session or Bunny main session is busy, ensured in-flight steers after a model switch use
  the newly selected model, and enforced read-only boundaries on delegated subtasks in `/plan` mode.
- Fixed Goal mode background-delivery deadlocks, premature single-turn context-window stops, and
  automatic resumption after 5-hour quota window resets (including responses without reset headers).
- Fixed `edit` line-number stripping misidentifying numeric first columns in TSV/tabular files,
  improved `read` PDF extraction for CJK text, oversized single pages, and dense vector layouts,
  protected current-turn media attachments from mid-turn pruning, and supported extended integer
  `format` keywords and `Type.Unsafe` schemas in MCP and on-demand tools.
- Kept custom model endpoint retries bounded when the host is online but the endpoint is
  unreachable, handled array-shaped streaming `delta.content` chunks on `openai-completions`
  providers, kept plain-text user messages separate from preceding tool responses, and fixed MiniMax
  API Key connectivity probes and Codex OAuth local callback port-conflict handling.
- Restored lossless self-healing when canonical session history files are missing, fixed Windows
  startup hangs when cleaning `migration.lock` under non-ASCII user paths, allowed read-only session
  exports while protecting `.minimax` configuration files, blocked untrusted workspaces from
  overriding built-in Skill names, hardened side-chat confirmation and Hook rewrite guards, and hid
  inactive `memory-manage` entries in `/skills`.

## 0.8.9 · 2026-12-17

### Improved

- Updated default service endpoints and web links to the MiniMax Code domains.
- Large managed-model requests are now compressed when supported by the server, reducing upload
  size.
- Reduced repeated processing of conversation history and tool results while preparing model
  requests.

### Fixed

- In Bunny mode, eligible unfinished tasks interrupted by a Runtime restart now resume
  automatically, while tasks waiting for permission or an answer remain paused for the user.

## 0.8.8 · 2026-12-10

### Added

- When running without a signed-in MiniMax account or saved region preference (and `MAVIS_REGION` is
  unset), the CLI automatically infers the default endpoint region from the system IANA time zone
  (mainland China time zones default to `cn`, and all other time zones default to `en`).
- Setting `MCODE_DISABLE_TELEMETRY=1`, `DO_NOT_TRACK=1`, or `MCODE_OFFLINE=1` — or adding
  `offline: true` to the active profile's `config.yaml` — now silences usage events, client and
  embedded Runtime metrics, automatic failure reports, evaluation trajectory uploads, startup/daemon
  automatic update checks, and background model catalog refreshes across the interactive TUI and CLI
  subcommands (`mcode exec`, `mcode acp`, `mcode app-server`), while keeping sign-in, explicit
  `mcode update` / `/update`, and configured model requests working.
- Computer Use adds a compact interactive observation view and batched actions, and deduplicates
  repeated screenshots of the same target inside PTC `run_code` while preserving prompt-cache
  prefixes to cut context usage during multi-step desktop automation.

### Improved

- `/feedback` diagnostic bundles now stream into ZIP64 archives on disk and upload as a stream
  (raising the packed archive cap with workspace snapshots to 4 GiB and extending upload timeouts
  and draft expiry), avoiding loading large archives into memory.

### Fixed

- Fixed Qwen AI Platform and QwenCloud MaaS endpoints demoting the `system` message role when
  thinking mode is enabled.
- Fixed stale context window, thinking effort, and variant parameters carrying over across model
  switches or retired default-model replacements; unsupported stored values now fall back cleanly to
  the active model's catalog defaults.
- Fixed pre-request File API media uploads counting against the model stream first-event timeout on
  slow uplinks; upload timeouts now scale with media size and retry notices stay consistent.
- Fixed per-project correlated subqueries in project listing causing high CPU usage and Runtime
  health-check timeouts on large local databases.
- Fixed archiving a session leaving running background subagents or async Bash tasks alive or
  delivering completion wake-ups to the archived session, and preserved settled background-task
  turns when forking session history.
- Fixed Bunny `send_to_user` failing or looping on stringified JSON arrays and malformed parameters
  from third-party models, as well as edge-case errors in background-task status forwarding and
  post-write space context reads.
- Fixed historical path-case mismatches on Windows reviving duplicate project entries when creating
  a session.

## 0.8.7 · 2026-12-09

### Added

- `/skills` now opens an interactive Skills manager where you can enable or disable built-in and
  local user/workspace standalone Skills directly with `Space` / `Enter` and refresh with `Ctrl+R`.
  Toggling updates `/` slash-command completions immediately, shares persisted disable state with
  Desktop when using the same data directory, and routes plugin-provided Skills to `/plugins`.

## 0.8.6 · 2026-12-09

### Added

- Every distribution, the public production build included, can start straight into the Bunny main
  conversation with `mcode --bunny`, optionally with an initial task
  (`mcode --bunny "follow up on this request"`). An explicit Bunny launch turns the Bunny switch on
  for that process regardless of the distribution's default, and never rewrites `config.yaml`.
  `--bunny` still applies to the interactive TUI only (`exec`, `acp` and other subcommands reject
  it).
- When an account is on hold, the interactive TUI and `mcode login` show an account notice with an
  appeal link; a Turn that fails because of the hold shows a fixed message without retry guidance.
- Browser Program adds a structured `input.arg` so long text no longer needs escaping, and supports
  holding keyboard and mouse input, reading page console messages and network requests, and reading
  form values live.

### Improved

- `/advisor` no longer asks for a context window after picking an advisor model: it uses that
  model's largest declared window, and keeps the advisor transcript prefix stable across Turns and
  over-budget consultations so less is re-sent.
- In `auto` permission mode, reading public HTTP(S) addresses no longer raises an approval card
  every time, and a public address can no longer redirect to a local or intranet address.

### Fixed

- Fixed grep / glob searches in a workspace that contains private runtime data, such as the home
  directory, repeatedly raising private-runtime-data approval cards.
- Fixed stdio MCP Servers inheriting local model API keys, cloud credentials and CI tokens at
  startup; long-running MCP tool calls are no longer evicted as idle, and concurrent reconnects no
  longer exceed the concurrency limit.
- Fixed the remote app-server idle check before an automatic update ignoring running background
  tasks, which killed background polling tasks.
- Fixed concurrent credential refreshes crossing into another account and re-issuing credentials
  that are already invalid.
- Fixed automatic compaction and the system reminder admitting on different request projections near
  the context limit, which double-counted historical images; a long Session that accumulates many
  images no longer fails on a single oversized serialization.
- Fixed reading WebP / JPEG images with trailing container data hanging; streaming very large tool
  call arguments no longer leaves the terminal unresponsive for a long time; a model repeating the
  same tool arguments is now detected as a loop and stopped.
- Fixed Computer Use component installation on Windows failing when antivirus briefly holds a file,
  and leftover half-finished staging directories no longer accumulate.

## 0.8.5 · 2026-12-07

### Added

- Bunny coordinator support: enter Bunny's main conversation (`MCODE_TUI_DEFAULT_AGENT=bunny`, or
  `mcode --bunny` on distributions that enable the shortcut) with `/new-bunny` in-place context
  resets, `/space` workline switching, `/library` delivered-file browsing, and delegated task
  session inspection.
- `mcode acp` adds `mcode/session/btw` (editor-side `/btw`) side questions: a hidden side session
  answers concurrently from the parent's latest committed boundary, including while a main turn is
  running, inheriting the parent's attachments and normal permission policy while auto-rejecting
  interactive `permission.ask` / `questionnaire.ask` prompts; answers never enter the main history
  and never block the main turn's settle.
- `mcode acp` accepts `--profile <name>` (or `MINIMAX_PROFILE`) to select the account and config
  profile, exposes a `contextWindow` session config option and usage metadata, returns a structured
  `models` catalog (`currentModelId` and `availableModels` with `_meta["minimax-code/model"]`
  thinking and context metadata) in `session/new`, `session/load`, and `session/resume`, and
  supports `session/set_model` (`provider/model[#variant]`, unambiguous bare model IDs such as
  `MiniMax-M4`, and legacy `m:...` values).
- The interactive TUI and `mcode exec` enable Programmatic Tool Calling (PTC) by default across all
  builds together with saved `run_code` scripts (`beta.ptcScripts`) and the `store` / `load` session
  store (`beta.ptcStore`), add `--no-ptc` for per-process direct tool calls, add `compaction.model`
  / `compaction.modelMode` (`cache_expired` by default) in `config.yaml`, and add proactive advisor
  mode (`advisor.mode: proactive`).

### Improved

- `/advisor` opens the advisor model picker directly on `Enter`, offers `model`, `on`, and `off`
  completions, and adds the global `Advisor` switch (`advisor.enabled`) to `/settings` with live
  status-line updates; proactive advisor reviews share a single cache-friendly system prompt prefix
  across mid-work and pre-delivery stages.
- Upgraded model request retry and stream recovery across turns and context compaction (honoring
  `Retry-After`, `x-ratelimit-reset-*` / `*-ratelimit-*-reset`, and `x-should-retry` headers, and
  resetting thinking-only interrupted attempts in the interactive TUI), and trimmed near-limit
  histories into a stateless request first when switching to a larger-window model.
- The `bash` tool now takes `timeout_ms` in milliseconds across direct calls and `run_code`
  (`tools.bash`) with up to 24 hours (`86400000`) for explicit background commands; `/status` and
  `/usage` hide the `5-hour` quota row on plans without a 5-hour cap; session titles default to the
  cloud-provided Flash model on official managed channels.

### Fixed

- Fixed `/context` not accepting `snake_case` context snapshot fields from the Runtime, and fixed
  `mcode acp` concurrent session/project writes failing with `database is locked` by upgrading write
  transactions to `IMMEDIATE`.
- Fixed `@minimax-ai/code-acp` failing with npm `ETARGET` / `notarget` from stale local cache
  metadata right after a new release by cleaning staging files and retrying once with
  `--prefer-online`.
- Fixed PTC context compaction persisting its resume reminder as a visible message instead of a
  hidden message, fixed `task_output` no-progress polling inside `run_code`
  (`TASK_POLLING_NO_PROGRESS`) and per-task read cursors, prevented disabled Skills from unlocking
  tools through `tool_search`, and preserved the parent's 1M context window and thinking effort when
  a subagent pins the same `MiniMax-M4` model.
- Fixed partial-stream recovery counting normal post-recovery streaming duration against the
  300-second retry window, fixed prompt-cache breakpoints landing on ephemeral per-request tail
  reminders, fixed BYOK Gemini `thought_signature` errors on user image turns following unsigned
  cross-model tool calls, and excluded `advisor` / `advisor_review` calls from main Session
  cumulative token totals.
- Fixed interrupted login attempts leaving orphan device-authorization leases, fixed local SQLite
  connections when the system temporary directory is unwritable (`PRAGMA temp_store = MEMORY`),
  fixed false model-replacement notices on `minimax_api` API Key turns, fixed same-name Agent
  migration overwriting symlink backups, and fixed `mcode update` under `lib64/node_modules`
  prefixes.

## 0.8.0 · 2026-11-28

### Added

- Advisor (`/advisor` and `--advisor`): pair the active session model with a second advisor model
  that the agent can consult on complex architectural decisions or trade-offs. Set
  `beta.advisor: false` in `config.yaml` to disable it.
- Remote MCP OAuth: authorize remote OAuth-protected MCP servers from `/mcp`, or with
  `mcode mcp login <name>` and `mcode mcp logout <name>`, covering user-configured servers, project
  `.mcp.json` servers (`--project`), and local Plugin servers (`--plugin`). Over SSH or with
  `--no-browser`, sign-in URLs can be completed by pasting back the redirect URL.
- Custom providers support the native Google Gemini protocol (`/model` onboarding and
  `mcode provider add --api-format google-generative-ai`), inline audio and PDF inputs for models
  that declare them, video inputs over OpenAI Chat Completions and Responses (`input_video`), and
  multi-key rotation via `options.apiKeys` in `config.yaml`.
- Pasting 5,000 or more characters saves the text as a `pasted-text.txt` attachment
  (`[Pasted text #1 +N lines]`) with single-keystroke `Backspace` removal and undo; shell commands
  starting with `!` stay inline.
- PTC is enabled by default for new sessions and adds session-local `store` / `load` (opt in via
  `beta.ptcStore: true`) and reusable scripts via `save_run_code_script` / `import()` (opt in via
  `beta.ptcScripts: true`), with the 64 KiB `run_code` source-length cap removed.
- Browser Use moves to a controlled-tab model with `mark_tab` (`page.keep()`) for one-turn
  carryover, isolated subagent profiles, and a dedicated QuickJS program worker (`browser.page()`,
  `browser.tabs()`, `browser.panel()`).
- ACP adds region-aware terminal and `MCODE_PROVIDER_API_KEY` authentication methods, lazy
  `session/new` ID reservation until first use, per-member delegation messaging/transcript/stop
  methods, and token/turn metadata under `_meta["minimax-code/turn"]`.
- `config.yaml` adds `smartCleanup.enabled` (default `true`) to control local data retention and
  backup expiry sweeps; invalid config sections now fall back to defaults with a diagnostic notice
  instead of blocking startup.

### Improved

- `mcode acp` binds stdio immediately and answers `initialize` while loading the Runtime in the
  background, and both `mcode acp` and `mcode exec` skip cold-start `smartCleanup` sweeps and
  parallelize auth lease projection with built-in tool setup. `@minimax-ai/code-acp` ships as a
  zero-dependency launcher.
- Custom provider `thinking.effortOptions` keywords (`off`, `minimal`, `low`, `medium`, `high`,
  `xhigh`, `max`, `ultra`) are ordered from weakest to strongest while keeping vendor-specific names
  and `default` in place; `←` / `→` in `/model` adjust thinking effort even while a search query is
  active.
- Model call retries share a unified budget (up to 10 retries within 300 seconds) with offline
  network waiting, empty-reply retries, and streaming repetition-loop detection; `usage.totalTokens`
  in `mcode exec` includes cache read and write tokens.
- `write` refuses to overwrite an existing file that has not been read in the current session or
  changed on disk since it was read; writes to MCode's own state directories and nested MCode
  launches inside `delete_guard` sandboxes are blocked before state is modified.
- Vela `tui.statusLine: [build-mode]` outputs raw Runtime `session` and `turn` IDs while keeping
  `request` as a 6-character opaque ref; per-message attachment limit increases from 10 to 20 (100
  MiB total); Windows and WSL default shortcuts avoid keys reserved by Windows Terminal.

### Fixed

- Fixed startup crashes and stuck recovery on older migrated sessions missing history checkpoints
  when recovering interrupted `run_code` turns, and repaired lagging Turn sequence allocators at
  startup.
- Fixed deleting a session leaving its subagent and background-task child sessions behind, and fixed
  abnormally ended Goal turns leaving returned `session_send` steers stuck in the queue.
- Fixed MCode launchers breaking after Homebrew or Linuxbrew Node.js upgrades by resolving the Node
  formula's stable `opt` path, and fixed `mcode update` under `vite-plus` shims.
- Fixed `--timeout` execution budget reminders leaking into subsequent turns of the same session,
  `/btw` failing to open after an aborted turn, non-UTF-8 console output decoding on Windows, and
  custom provider compatibility with Mistral, Vertex AI Gemini, Gemini 3 / 4, and OpenCode Go.

## 0.7.2 · 2026-10-30

### Added

- Programmatic Tool Calling (PTC, beta): when enabled, the agent writes a `run_code` program that
  combines `read`, `grep`, `bash` and other tool calls in a sandbox and brings only the filtered
  results back into context, which suits bulk file reads and multi-step tasks. Turn it on under
  Preferences in `/settings` (stored as `beta.ptc` in `config.yaml`, off by default), or use
  `mcode --ptc` / `mcode exec --ptc` for the current process. It applies to new Sessions and the
  next compaction, not to a running Session, and whether it applies depends only on the Session's
  tool-call mode, so the prompt prefix of a Session no longer changes between turns. Tool
  permissions, approvals and cancellation work as before, and read-only subagents still call tools
  directly. In the transcript `run_code` lists its child calls as a group and hands each child call
  its full result.
- Prompt suggestions: when a turn you started finishes, the empty composer shows a likely next
  message as placeholder text; press `Tab` to fill it in. Turn them off or on under Preferences in
  `/settings` or with `promptSuggestion.enabled` in `config.yaml`. Suggestions are on by default for
  users who never chose.
- Browser Use adds a `run_script` action for page checks single actions cannot express: holding keys
  while moving, modifier keys combined with mouse input, timed or repeated input, and loops that
  read page state before deciding where to click. Keys and mouse buttons still held are released
  when the script finishes, fails, times out or is cancelled. Available only in the TUI headless
  browser.
- Plan Review shows the plan file path and opens the full plan with `Ctrl+O`. Closing the full view
  preserves the selected action and the feedback draft.
- Local plugins can declare subagents for delegated tasks, official Marketplace plugins can declare
  subagents, and local plugins can declare Apps (`*.app.json`) whose tools the agent calls through
  `mcode-tools`. Invalid App references are skipped with a diagnostic and the rest of the plugin
  still loads.
- `config.yaml` adds a `requestMedia` block, read on every use so changes need no restart.
  `requestMedia.image.max_width`, `max_height` and `max_base64_bytes` set the size every image
  entering the conversation is encoded to (defaults 2000 px, 2000 px and 4.5 MiB), and
  `requestMedia.recoveryDivisor` (default `2`) sets how much of the images a rejected request keeps
  when it is resent. Invalid values fall back to the defaults field by field.
- `config.yaml` adds `permission.nativeDelete`, default `false`. When `true`, new Bash calls use the
  current shell's native delete commands instead of moving files to the trash, so deleted files may
  not be recoverable. Normal permission modes, sandboxing and the root/home recursive-delete
  protection remain active; delete targets that cannot be resolved statically go through normal
  permission approval instead of being rejected, while drive roots, Windows system directories and
  recursive deletion of home stay rejected in every mode.
- Windows TUI adds `skipWindowsHardSafetyChecks` in `config.yaml` to opt out of command-text and
  path checks that can reject valid scripts. It defaults to `false` and requires a restart.
- `MCODE_BROWSER_USE_SWIFTSHADER=true` enables software WebGL rendering in the TUI browser on
  machines without a usable GPU. It is intended for trusted local page testing; CPU rendering is
  slower.
- ACP accepts images in prompts and replays image attachments when a Session is loaded again.
- The default tool-discovery budget for stdio MCP servers rises from 15 to 30 seconds, so servers
  that install dependencies on first launch are more likely to provide tools in the current turn.
  The effective budget is still the smaller of this default and the server `timeout` in `mcp.json`.
- Plugin MCP servers no longer have a 128-tool limit, and when there are more than 64 MCP tools or
  their schemas take too much context they are loaded on demand through `tool_search`.

### Improved

- Images in each request stay within a budget: 20 images for minimax M3 models and 100 for other
  models unless the model sets `max_images_per_request`, and two thirds of the request body budget
  in bytes. When a provider rejects a request for carrying too many images or too many bytes, the
  turn drops the older images and resends once instead of failing every later request the same way;
  the newest image is always kept, and dropped tool result images are saved to the Session's
  `reports/tool-outputs/` folder and replaced with a note giving the path.
- `requestMedia.image` is now the only resize applied to Read tool images, attached images and
  browser screenshots, and a scaled-down image carries one note about its original size instead of
  two.
- Compaction summaries no longer send images to the summary model; each image is described by its
  saved path. Compaction for custom providers (BYOK) reuses the main request's prompt-cache prefix
  and falls back to the previous standalone request when the provider does not accept it.
- Compaction retains reusable procedures and dead ends so repeated work is avoided, and the latest
  user request outranks stale pending work after a compaction.
- Stopping the main conversation also stops background subagents, and background tasks follow
  configuration, with more reliable handling of concurrent stop and result notifications.
- The Runtime no longer edits shell profiles such as `~/.zshrc` and `~/.bashrc` or the Windows user
  `PATH`; it adds its `bin` directory only to the `PATH` of its own process and child processes. To
  use the `mcode` command in your terminal, install it with the install script or `npm i -g`.
- Long streaming replies render faster: the streaming reply redraws at a rate based on how long it
  takes to render, while the composer and status bar still update every frame. Code blocks over 64K
  characters or 1,250 lines skip syntax highlighting and are shown as plain text.
- Regular reads and appends in long sessions no longer rescan the full history chain.
- Deleting a third-party connection moved from `/model` to `/provider`: press `d`, and on the
  confirmation page only `y` deletes; any other key, including Enter, cancels. Deleting removes the
  connection's saved API key and all of its models.
- The `agents` / `background` counts in the `tui.statusLine: [build-mode]` status line follow
  notification receipts persisted by the Runtime, so finished background tasks and sub-agents still
  count until their results are handed back to the agent.
- Built-in subagents can use your configured MCP servers and plugin tools. The tool selectors in
  `agent.md` follow one rule for built-in, custom and plugin agents: tools whose names start with
  `mcp__` are filtered by `mcpServers`, other tools by `tools`, and `disallowedTools` removes any
  tool.
- The built-in deep-research skill is a single writing guide instead of a five-step flow, so
  research tasks finish faster with less output. Reports are saved to the working directory and the
  absolute path is returned.
- With BYOK models, replies, Session titles and prompt suggestions are no longer sent to content
  review.
- Sending a message no longer waits for the Token Plan quota to refresh, so it goes out immediately
  even when the quota cache has expired.
- A Session that is running in another MCode process is read-only in this one: your message is not
  sent as a steer or queued, and the draft is kept. When the other process finishes, the Session
  refreshes and you can press Enter to send.
- When remote token counting fails for a BYOK model, the context usage falls back to a local
  estimate without blocking the conversation, and probing stops when the endpoint is unsupported.

### Fixed

- Fixed a turn ending silently when the model used the whole output limit while thinking, before
  producing any text. The cut-off response is discarded and the request is retried with a hint to
  reason more briefly, up to 3 times.
- Fixed turns stopping silently as if they had finished normally when an Anthropic-compatible stream
  was cut off without a `stop_reason`. You now see a model service error and the content received so
  far is kept.
- Fixed `web_search` failing with 401 in long turns because it kept the login token from the start
  of the turn after the token was refreshed.
- Fixed a Session staying in the running state and refusing new messages after the turn's final
  result failed to save to the database.
- Fixed images that cannot be decoded entering the conversation history, which made every later
  request fail with 400 after a single bad image.
- Fixed the Git Bash path safety check and the root/home recursive-delete guard misreading a heredoc
  body passed to an interpreter such as python or node, which blocked valid commands.
- Fixed a Bash `rm` that is moved to the trash losing `-f` and treating a redirect such as `2>&1` as
  a file to delete, so cleanup no longer stops the commands after `&&`. Missing files, empty
  arguments and repeated targets no longer incorrectly stop cleanup.
- Fixed moving a file to the Trash inside the sandbox possibly overwriting a file with the same
  name, and on macOS no longer plays the Finder sound for every file.
- Fixed `edit` with `replace_all` falsely failing on files with a BOM or CRLF line endings.
- Fixed built-in agents being unable to reply when their configuration file was missing or damaged.
  Startup restores the factory content, archiving a damaged file in the same folder first, and keeps
  only the model settings; use a custom agent for custom behavior.
- Fixed `mcode init` with the default or a relative directory leaving the first Session without a
  resolvable project, and fullscreen mode not scrolling to `/status` and other inspection panels
  after browsing history.
- Fixed `mcode exec` hanging on Node 26 when the global `fetch` negotiated HTTP/2; TUI connections
  now always use HTTP/1.1. `mcode exec` also exits on stop or timeout when the process reading its
  stdout stops reading, with code 6 on timeout and 130 on cancel.
- Fixed compaction and review steps counting toward `--max-steps`.
- Fixed a Goal continuation or automatically sent queued message stopped by content review being
  reported as an empty response instead of as stopped by review.
- Fixed forking a Session from a message sent mid-turn failing with HTTP 400, and being signed out
  after a failed credential save caused an old refresh token to be reused.
- Fixed startup being blocked for up to 30 minutes after MCode exited during startup and left a
  storage lock behind.
- Fixed Session-owned files the Runtime hands to the agent, such as large tool output, attachments
  and compaction snapshots, prompting for a permission that could not be auto-approved.
- Fixed context usage staying empty until the next reply after a manual `/compact`.
- Fixed `/status` showing the name the account was registered with instead of its current name, and
  the 5-hour quota countdown exceeding the window length.
- Fixed mouse report fragments such as `;24M;35M` appearing in the composer while the TUI was busy.
  A split fragment could also be read as Escape and stop the running task.
- Fixed long integers in tool arguments (beyond 2^53, such as 18-digit ID numbers) being silently
  changed when the model wrote them without quotes, and built-in tools loaded on demand through
  `tool_search` rejecting numeric fields the model wrote as strings.
- Fixed App calls in the agent's `bash` failing with
  `Embedded mcode-tools requires MCODE_AUTH_PROVIDER=shared-broker` when another `mcode-tools` came
  earlier in `PATH`.
- Fixed repeated "context compaction failed" errors when a bash background task finished, its
  notification started a new turn, and that turn triggered automatic compaction.
- Fixed disappearing message history, repeated warnings and clipboard read error handling, and
  clipped long hints in narrow terminals to prevent redraw crashes.
- Fixed missing review prompts after a plan is written and queued questionnaire answers that could
  leave execution stuck.
- Fixed a background task message being treated as the current user, and a message inserted mid-turn
  no longer acts as a fork boundary.
- Fixed the agent writing "(Recommended)" into question option labels, which duplicated the
  recommendation marker.
- Fixed an Agent configuration model ID containing a slash being rejected.
- Fixed a stream that holds the response until generation finishes failing after about 5 minutes
  with `LLM request timed out`; the stream idle bound is now 60 minutes while the first-response
  bound stays 300 seconds.

## 0.6.5 · 2026-10-09

### Fixed

- The output-speed readout no longer spikes at the start of a turn. Output buffered upstream and
  released in one burst is now excluded, so a burst arriving within the first tenth of the request
  no longer reports a rate far above what the model actually produced.

## 0.6.4 · 2026-10-08

### Fixed

- While you are scrolled back through a long conversation, output that changes or removes text
  already in terminal scrollback no longer moves the viewport to the top of the session. Without
  recent input, the screen repaints in place and the full history rebuild waits for your next
  keystroke; readers following the latest output stay at the bottom.
- Settled one-time feedback, such as the previous run's duration note, finished `!` shell blocks,
  and earlier run errors, now stays in the transcript once later output follows it instead of being
  removed from the middle of the conversation, so later rows no longer shift.
- `cron once --after` accepts `w` (weeks), alone or combined with other units such as `1w2d`.

## 0.6.3 · 2026-10-08

### Added

- Customize the main Agent's system prompt at startup with `--system-prompt` or
  `--system-prompt-file`, or extend it with `--append-system-prompt` or
  `--append-system-prompt-file`. Available in the interactive TUI, `exec`, `exec review`, and ACP.
- Replacement and appended prompts can be combined. They apply only to the current process, preserve
  runtime rules and project instructions, and do not affect Task child Agents. A missing or empty
  prompt file stops the launch instead of running without it.
- Start a new Session in lightweight conversation mode with `--mode lightweight`. It sends a small
  conversational system prompt and no tool schemas, and omits workspace instructions, Skills, memory
  blocks, and MCP schemas, so it cannot inspect or change local files. The mode is fixed when a root
  Session is created and cannot be combined with `--session` or `--continue`; child Agents,
  `/compact`, and ACP stay on the standard context. Reopening a lightweight Session keeps its mode
  and shows `Lightweight` in the status line.
- Each model request attempt now has a first-response bound and a stream idle bound, both 300
  seconds by default. A request that passes a bound is aborted and reported as a retryable timeout,
  so the normal model-request retry runs instead of the turn waiting on a provider that never
  answers. Override the bounds with `MCODE_LLM_FIRST_EVENT_TIMEOUT_MS` and
  `MCODE_LLM_STREAM_IDLE_TIMEOUT_MS`, where `0` disables a bound.

### Improved

- A single model request carries at most 20 images by default. Older images in the request are
  replaced with a text note while the stored history keeps every image, and a provider that allows
  fewer images per request can set `max_images_per_request` on the model (`api.mistral.ai` defaults
  to 8). When compaction is rejected for too many images, it retries with attachments replaced by
  text.
- Deterministic provider rejections, such as an image limit or an HTTP 400 `invalid_request_error`,
  are now reported immediately with the upstream reason instead of being retried, and suggest
  `/compact` or `/new` instead of `/retry`.

### Fixed

- While you are scrolled back, output that shrinks the layout, such as a task list collapsing when a
  reply ends, no longer moves the viewport to the top of the session. The released rows are padded
  and the history rebuild waits for your next keystroke.
- After the agent asks you a question, the turn now waits for your answer instead of ending as a
  retryable empty-response failure.
- `/retry` during a running response now says to stop the running turn first, instead of reporting
  that there is no failed response to retry.
- Clearing or pausing a Goal while a response is still running now says that the current response
  keeps running and to press Esc to interrupt it, instead of implying the turn already stopped.

## 0.6.2 · 2026-10-02

### Fixed

- In a `/btw` side session, pressing Esc on an empty Composer no longer suggests editing the latest
  message; `/edit` is unavailable there.
- Switching between a side session and the main conversation no longer resets the main run's
  Running/Loading timer to zero.

## 0.6.1 · 2026-10-01

### Added

- `/doctor` and `/feedback` now work inside a `/btw` side session, so you can diagnose or report a
  failed side response without leaving it.

## 0.6.0 · 2026-10-01

### Added

- `/retry` now works inside a `/btw` side session. When a side-session model request fails and can
  be retried, run `/retry` there to resend the side session's last message without switching back to
  the main conversation.

### Improved

- The official default model is now `MiniMax-M3.1-Flash-Preview` when no model has been selected.
- When a Goal is marked complete, the agent now ends with one final reply that summarizes what was
  done and where the deliverables are, instead of stopping right after the status update.
- Safety refusals from the model provider are no longer retried, including on BYOK. The original
  error is shown and identified as a refusal from the model provider.
- TLS record verification errors during a model request now trigger the automatic retry like other
  transient network failures.

### Fixed

- In regular mode, the screen no longer jumps back to the opening logo and replays the whole
  conversation while a run is in progress. Rows that can still change stay on screen above the
  footer until they are final.
- The `tok/s` speed is no longer inflated when the provider hides thinking text; generation time now
  starts when thinking starts.
- Fixed repeated failures after context compaction during an automatic continuation.
- Context compaction through OpenAI-compatible Chat Completions providers no longer sends an empty
  `tools` list, which some backends rejected with HTTP 400.

## 0.5.10 · 2026-09-30

### Fixed

- Your own messages now appear exactly as typed in the conversation, pending instructions, and the
  transcript viewer. Text such as `__pycache__`, `*`, and a leading `>` is no longer reformatted as
  Markdown, and trailing blank lines no longer add empty rows.
- The TUI no longer stays stuck showing a run as in progress after Runtime has already finished it.
  Enter now sends a new message instead of steering the finished run, and queued messages are no
  longer held back.

## 0.5.9 · 2026-09-30

### Added

- The build-mode status line now reports `background=N`, the number of active background tasks in
  the current root session. Bash still owned by its foreground tool call is not counted, and the
  count holds at `1` after a turn settles until a fresh task list arrives, so a command that has
  just moved to the background is not reported as `0`.
- `worktreeRefreshBeforeCreate` in `config.yaml`, on by default, fetches the selected upstream
  before a new worktree is created.
- The OpenAI Codex OAuth entry in model settings is enabled by default; set `beta.codexOAuth: false`
  to hide it.

### Improved

- BYOK requests now apply byte limits to large media and accumulated history context, reducing
  failures caused by oversized requests.
- Long conversations load their file list and history navigation with less data, making browsing
  them faster.
- The MiniMax API-key route now uses the same official model catalog as the signed-in route.

### Fixed

- Stopping a conversation with Esc also cancels the background Bash commands and subagents it owns,
  and their completion notices no longer restart the conversation. Their results stay available to
  the next turn. Switching sessions and `/clear` continue to leave background work running.
- Editing and rewinding a message now works after an interrupt that left only a background reminder
  behind.
- Terminal errors from a failed run are cleared when the next run starts, so a successful retry no
  longer shows the earlier error again.
- The thinking toggle for M3 models is sent as a thinking setting instead of a generic reasoning
  effort.

## 0.5.8 · 2026-09-28

### Added

- Added M3.1-Flash-Preview to the built-in fallback model catalog.

### Improved

- Plugin Hook messages appear in the active conversation and restored history, making Hook results
  visible without adding them to model context.

### Fixed

- Restoring a session with `--session` or `--continue` clears terminal scrollback left by the
  previous process before replaying history, avoiding duplicate content. Normal startup preserves
  shell history.
- Improved output queuing on slow terminals and waits for pending output before exiting, suspending,
  or opening an external editor.

## 0.5.6 · 2026-09-28

### Added

- Custom provider setup can import models from `/models` with the API key entered during setup.
  Search and select a model, then save the imported models after a successful connection test; retry
  discovery or enter a model ID manually when needed.

### Fixed

- Token speed now uses actual provider output tokens and the generation window, excluding the wait
  for the first token and tool execution. Streaming text estimates are no longer shown; confirmed
  speed remains visible while waiting for subsequent requests or tools.
- History reloads preserve generation timing. Older messages without timing are excluded from speed
  statistics, and speeds below 10 token/s retain one decimal place.
- Bash tool descriptions are displayed as plain text instead of receiving shell command syntax
  highlighting; actual commands retain syntax highlighting.

## 0.5.5 · 2026-09-27

### Added

- Terminal titles show the current state, session name, and MCode, for example
  `Needs approval | Fix login | MCode`, and follow session renames and switches. Notifications for
  completed turns, failures, permission requests, and questions identify the session and suppress
  duplicates; completion waits for the session's queue to finish. Configure them with
  `tui.terminalTitle` and `tui.notifications` in `config.yaml`.

### Improved

- Bash commands that automatically move to the background now have a one-hour default and maximum
  total timeout. Explicit background tasks also default to one hour when no timeout is specified.
  Foreground calls may return a task ID after 60 seconds without resetting the command timer.
- Reduced the dependencies loaded at startup to keep the startup bundle smaller.
- Improved automatic context compaction reliability: large-context models reserve room for replies
  and start compacting earlier, and adaptive-thinking models at high reasoning effort no longer fail
  repeatedly when reasoning consumes the output budget.
- Update downloads follow the same proxy settings as the TUI.
- Memory tool results shown to the model are limited to 16 KiB, with a preview of the beginning and
  end and guidance for reading more.
- Long sessions repeat less work when indexing and replaying history.

## 0.5.4 · 2026-09-24

### Added

- Press `Ctrl+S` in `/model` to add or remove a favorite. Favorites appear in a separate group at
  the top, retain their insertion order, and persist across sessions.

### Fixed

- Scrolling back through chat remains detached from the latest output when the viewport grows or
  content and the footer shrink.

## 0.5.3 · 2026-09-24

### Added

- Type `@` to select an installed Plugin. Its source identity is preserved when sending, queueing,
  restoring drafts, and editing history, so plugins with the same name cannot replace one another.

### Improved

- Bash tools describe the selected shell and the current turn's background capabilities. Managed
  foreground commands wait up to 60 seconds before returning a task ID, with one command deadline
  covering foreground and background execution.
- Large Bash results preserve the beginning and end of the output, report process outcomes and
  output persistence separately, and keep task receipts bounded.
- `/theme` uses the left and right arrow keys to select light, automatic, or dark appearance. Custom
  theme watching reconciles once at startup to catch edits that could otherwise be missed.
- Workspace Skill directories (`.agents/skills`, `.claude/skills`, and `.minimax/skills`) support
  symbolic links to other locations and watch linked directories for additions and changes.

### Fixed

- Pressing `Esc` before the model has produced an answer or used a tool restores the submitted
  message to the composer, preserving attachments and text entered while stopping.
- Closing autocomplete, history search, settings, or multiline input restores the released chat area
  correctly. Reading earlier messages keeps your position while output arrives, and sending a
  message resumes following the latest output.
- Editing or rewinding history clears todos from discarded turns and stale duration indicators.
  Entering the complete `/rewind` command while editing still runs the local command.
- Large-file edit previews now bound diff size and computation time. Omitted previews show a clear
  notice instead of incorrectly reporting no changes.
- Goal tool calls outside a bound Goal turn return a recoverable error without ending the user turn.
- Windows managed updates validate the installed package through its Node entry point, including
  installation paths containing spaces and shell metacharacters.

## 0.5.2 · 2026-09-22

### Added

- `/theme` opens a theme panel with live preview. Pick from the built-in `minimax`, `midnight`,
  `graphite`, and `aurora` themes, or write your own theme file under `tui/themes/*.json`. Each
  theme provides both a dark and a light palette, and the appearance follows your terminal's
  background until you lock it to light or dark.
- Custom theme files support partial overrides, color aliases, syntax palettes, and hot reload, so
  editing a theme you are already using takes effect without restarting MCode.
- The theme choice is stored in `tui/tui-settings.json` alongside `tuiMode` and can also be set as
  `<theme-id>/light` or `<theme-id>/dark` to pin one appearance. An unrecognized value falls back to
  the default theme instead of blocking startup.

### Improved

- Long conversations stay responsive by reusing verified history and loading less at runtime.
- A failed optional Provider preset sync no longer blocks startup as long as the existing
  configuration stays intact.

### Fixed

- Fixed the transcript jumping back to the start of a conversation when a long turn ended after you
  had scrolled up. Previously visible content now stays in place and the composer remains at the
  bottom.
- Fixed style-only redraws leaving a stale composer, status bar, or duplicated body text behind in
  Apple Terminal. Visible-region repaints now erase in place instead of scrolling old lines into the
  terminal's native scrollback.
- Fixed failed commands being reported as successful when Bash ran through the Windows PowerShell
  wrapper; the native exit code is now preserved.
- Attachment paths are resolved automatically in WSL, so Windows drive letters, UNC paths, and
  `file://` URLs can be attached directly.
- Rewriting private configuration files on Windows no longer interrupts startup.
- Session history writes that wait on a busy store are retried, and stopping a turn while a write
  waits keeps the turn's stopped state.

## 0.5.1 · 2026-09-21

### Improved

- Reduced repeated history processing and token estimation in long conversations.
- Provider setup now displays the Base URL and supports editing it with `ctrl+e` before testing.
  Failed connection tests clearly indicate that changes were not saved. The Z.AI and Zhipu presets
  label their Coding Plan and API endpoints separately.

### Fixed

- Fixed `/btw` side conversations failing to open while tools are running.
- Fixed multiline text pasted by terminals without bracketed-paste framing being submitted line by
  line.
- Kept the input method candidate window anchored to the composer during redraws, including on
  Windows terminals, and prevented stale history rows after content changes.
- Local sessions using custom providers or API keys no longer require a managed login for title
  handling, and the welcome screen no longer asks you to sign in when the selected custom provider
  does not need a MiniMax account.
- Token estimates for Z.AI and Zhipu Coding Plan endpoints no longer fall back to a local
  approximation after a failed token-count request.
- Memory edits containing `$&`, `$$`, or similar sequences are inserted literally.

## 0.5.0 · 2026-09-20

### Added

- Interactive sessions support `mcode -m <provider/model>` to select a model for that session.
- Provider setup supports explicit context and output limits, image input capability
  (`--support-image`), and testing before saving with `--use`.
- ACP clients can discover enabled Skills for the attached session's Agent and workspace alongside
  native slash commands.
- Fullscreen Transcript supports clicking and dragging the scrollbar. An optional `context-meter`
  status line item shows remaining context capacity.
- Each GitHub Release includes a versioned npm installation archive, `minimax-code-X.Y.Z.tar.gz`,
  with a `.sha256` checksum.

### Improved

- Reduced repeated history processing and token estimation during long conversations.
- Provider presets import their explicit reasoning effort options.
- Source builds now use `~/.minimax` as the default data directory, the same as the published npm
  CLI. Data in the earlier `~/.minimax-code` default is not moved; set `MINIMAX_DATA_DIR` to keep
  using it.
- Automatic metrics and diagnostics uploads are off by default and require their own consent; global
  opt-outs are honored.

### Fixed

- Preserved terminal scrollback during redraws and kept collapsed thinking summaries and the
  composer visible when content shrinks.
- Settings updates now reject malformed configuration files without overwriting their contents.
- Invalid attachment markup is removed from assistant messages even when no valid attachment
  remains, and path-based attachments no longer show duplicate placeholders.
- Thinking-enabled custom connections to Mistral, SiliconFlow, DashScope, and Kimi Coding send the
  system prompt with a role those endpoints accept.
- Resource files of built-in and active-Agent Skills can be read in every permission mode.
- Content review failures are reported as such instead of as connectivity problems.
- Context usage is recalculated after compaction instead of showing the pre-compaction value.
- Bash deny and ask rules also match commands prefixed by transparent wrappers such as `nohup` or
  `timeout`.
- Terminal control sequences in model output are sanitized before display, and reading MCode's
  private runtime data requires approval.
- Configuration files that can hold credentials are restricted to owner access.
- `replace_all` edits keep literal `$` sequences.
- Session diffs report renamed files under their destination path and keep Unicode paths.
- A blank `NO_PROXY` falls back to `no_proxy`, and updates work when npm is provided through a pnpm
  shell shim.

## 0.4.12 · 2026-09-18

### Improved

- The default status line shows context capacity before usage is available, then switches to the
  remaining percentage as usage updates, avoiding duplicate context indicators.

### Fixed

- Terminal scrollback is preserved when session status updates trigger a redraw, preventing the
  history from being cleared or Windows Terminal from jumping to the beginning.

## 0.4.11 · 2026-09-17

### Fixed

- Pasted image paths on macOS and Linux now support escaped spaces, including long filenames and
  filenames containing both backslashes and spaces.
- The top login status now refreshes immediately after signing in or out.

## 0.4.10 · 2026-09-17

### Improved

- The default status line shows the current context capacity, such as `Context 1M` or
  `Context 512K`. Users with a custom status line can enable `context-window` in `/statusline`.

### Fixed

- New sessions and default-model updates now preserve the selected context capacity.
- Messages submitted during context compaction now enter the waiting queue instead of failing to
  send.
- Completed Shell command results no longer reappear in subsequent conversation turns.

## 0.4.9 · 2026-09-16

### Added

- `mcode exec` and `mcode exec review` support `--effort` to choose reasoning effort for a single
  run. Unsupported levels fail before execution, and the override does not change the session's
  saved effort.

### Fixed

- Fixed saving and restoring the default reasoning effort, so new sessions and submitted requests
  use the same level shown in the model picker and status line.
- Model selection now respects configured effort defaults and fixed levels while preserving the
  Thinking Off setting.

## 0.4.8 · 2026-09-16

### Added

- Explore subagents can run foreground Bash commands to inspect code and Git state, with a read-only
  filesystem policy when sandboxing is available.

### Improved

- Improved content review handling with guided response regeneration and fixed replies when
  applicable, while retracting blocked drafts.
- Improved responsiveness when previewing very long thinking output, while keeping the full text
  available in expanded details.
- Unified elapsed time in the running status, turn summary, and Goal display using `s`, `min`, and
  `h`, retaining seconds for runs longer than an hour.

### Fixed

- Restored the thinking toggle for capable custom provider models without changing their existing
  effective thinking defaults.
- Fixed startup failures when custom agents conflict with built-in agent names, preserving custom
  configuration during migration.
- Improved cancellation of streaming responses from compatible providers so interrupted reads can
  finish promptly.
- Restored editable image labels when editing a previous message with double Esc or `/edit`. Images
  can be removed, restored with undo, previewed when a local file is available, and resent.
- Fixed attachment validation errors when sending images or files during an active run, and
  prevented accepted attachments from being lost when temporary draft files are cleaned up.

## 0.4.7 · 2026-09-15

### Added

- Choose terminal, coding, or general work instructions for non-interactive runs with
  `mcode exec --prompt-mode tui|coding|work`; terminal mode remains the default.

### Improved

- New custom provider models enable switchable thinking by default when supported. Existing model
  settings and explicit thinking choices are preserved.
- Discover models from compatible gateways that expose an OpenAI-style model list. Connection tests
  now use the model's configured output limit.

### Fixed

- Improved MCP compatibility for server and tool names, isolated connections across sessions, and
  prevented connection tests from continuing tool discovery after a timeout.
- Fixed background Shell results being lost in subtasks and cleaned up remaining background work
  when a subtask ends.
- Prevented retries from replaying custom provider responses after visible output has begun.
- Preserved messages sent during an active run when the run ends abnormally, keeping conversation
  history consistent.

## 0.4.6 · 2026-09-14

### Improved

- Preview pasted images above the input, including format, dimensions, file size, and filename. Move
  the cursor back to an image label to view it again. Terminals without image support still show
  image details.
- Press Esc to dismiss an image preview; Enter continues to send. Preview failures do not prevent
  sending the original image.

### Fixed

- Removed extra per-message arrows and command highlights in terminals such as iTerm2, and avoided
  terminal markers interfering with cursor positioning during redraws.

## 0.4.5 · 2026-09-14

### Improved

- Web search now uses a built-in tool without waiting for a separate search MCP service to start.
  User-configured MCP servers continue to work as before.
- Removed the search service component that is no longer needed in the installation package.

## 0.4.3 · 2026-09-13

### Improved

- Configure model-level `compat` in `config.yaml` for custom providers to declare upstream message
  roles, token parameters, and thinking formats when using a gateway. Explicit configuration is
  required for these overrides to take effect.

### Fixed

- Removed the duplicate, truncated original title from the session rename panel. The input retains
  the complete title and scrolls as you move the cursor to edit it.

## 0.4.2 · 2026-09-11

### Added

- Automatically load project MCP servers from `.mcp.json` in the session's main working directory,
  with configuration sources and connection status visible in `/mcp`.
- Switch supported model context sizes, including M3 512K / 1M, with Tab / Shift+Tab in `/model`;
  save the selection for the current session and future use.
- Where OpenAI Codex login is available, choose browser or device code login, with cancellation and
  retry for expired codes.

### Improved

- Refresh a third-party connection's model list in `/provider` with `r`, and edit its API Key, Base
  URL, models, or alias with `e`.
- Reuse an existing provider connection when adding models without entering the API Key again; add
  another account explicitly when needed.

### Fixed

- Fixed mismatched tool arguments when multiple OpenAI Responses tool calls stream concurrently.
- The side-conversation shortcut now clearly warns when no side conversation exists and directs you
  to run `/btw` first.

## 0.4.1 · 2026-09-11

### Improved

- Switching models in an existing conversation warns that prompt cache reuse may be lost and
  additional costs may apply.
- Goal displays its current wait reason, including result verification.
- Goal pauses after three consecutive rounds without tool calls to prevent continued idle execution.

### Fixed

- Restored the terminal-specific system prompt, with capability instructions following the enabled
  features.
- Fixed Goal continuation after user intervention and late usage settlement, and allowed queued user
  messages to proceed while a Goal waits on dependencies.
- Shortcut hints follow custom keybindings, including aliases and disabled bindings.
- Background task details show the full command and error, wrapping long and multiline content.

## 0.4.0 · 2026-09-11

### Added

- Review local changes with `/review` or `mcode exec review`, with findings linked to file
  locations.
- Run Shell commands with `!`, keep results local with `!!`, and use Tab to complete commands and
  paths.
- Customize the status line interactively with `/statusline`, apply changes immediately, and display
  output from a custom command.

### Improved

- Slash commands support argument hints and continued completion; command panels use consistent
  titles, borders, and action bars.
- Headless tasks provide structured output validation and clearer progress and failure diagnostics.

### Fixed

- Improved recovery when context compaction encounters oversized input, and preserved history
  consistency when forking conversations.
- Diagnostic reports retain available files when part of the collection fails.

## 0.3.11 · 2026-09-09

### Fixed

- Fixed long-running tasks stopping with a 401 error after repeated sign-in credential renewals.

## 0.3.10 · 2026-09-08

### Improved

- Selected options use consistent blue highlighting across TUI menus and pickers.
- Command descriptions consistently use English across the command menu.

## 0.3.9 · 2026-09-07

### Fixed

- `/btw` and `/side` sessions now follow the parent session permission mode without an extra
  confirmation step. Full access needs no additional approval; other modes retain their normal
  checks.
- Draft recovery cleanup skips missing files, preventing repeated no-op deletions from exhausting
  the safety budget and disrupting later operations.

## 0.3.8 · 2026-09-07

### Improved

- `/status` now shows the running version, account and plan, instruction file sources, Default/Plan
  mode transitions, and remaining 5-hour and weekly quotas with reset countdowns.
- The compact status panel wraps long paths and keeps local configuration visible while account
  details load or when the account request fails.
- `/logout` and `mcode logout` print a complete browser sign-out link and open the page for the
  current account region and environment. On remote or headless machines, copy the link to your
  browser; command completion does not wait for the browser or page result.

### Fixed

- Fixed authentication when uploading automatic error reports from a signed-in account.

## 0.3.7 · 2026-09-07

### Improved

- Long sessions search and render more smoothly, with cached search indexes and stable Markdown,
  fewer history replays during terminal resizing, and clearer tool retry summaries.
- The default status line warns when remaining context reaches 25% or less. Explicitly configuring
  `context-remaining` keeps valid usage visible; narrow terminals prioritize essential status.
- Terminal notifications support focus-aware policies and configurable delivery methods, with
  improved compatibility for cmux. Composer keyboard hints follow the current platform.

### Fixed

- Improved shared login recovery when switching accounts, cancelling login, or starting offline,
  including concurrent credential renewal and delayed logout synchronization.
- Installation and repair guidance now preserves the selected package, version, and registry and
  explains how to restore native SQLite dependencies when npm 12 blocks installation scripts.

## 0.3.6 · 2026-09-07

### Fixed

- When MCode shares its data directory with MiniMax Desktop, official model endpoints are now
  resolved in memory for the current environment: reading configuration or first-run initialization
  no longer writes new official endpoints into the shared config file, so older Desktop versions
  keep working alongside the TUI. Custom (BYOK) endpoints behave as before.
- Legacy model recovery now also covers numbered model aliases and retired default models, and
  applies consistently to the model list, Goal model checks, and login checks: selections pointing
  at the legacy official gateway resolve to the same-name official model, then the configured
  default model, then the current official default. Shared default models, session model references,
  and migration records are preserved; only explicit user selections are written back to
  configuration.
- Installing or updating with npm 12 no longer breaks the native SQLite module: install and update
  authorize the MCode and `better-sqlite3` lifecycle scripts and keep optional native dependencies.
  When native SQLite fails to load, startup prints a repair command matching the install registry,
  and early startup errors are reported instead of failing silently.

## 0.3.5 · 2026-09-07

### Fixed

- Legacy model repair now also covers resuming sessions and queued messages, not just startup:
  selections from the legacy custom provider switch to the same model on the official MiniMax
  provider, or to the official default model when the same model is unavailable, and the repair is
  saved to the session or default configuration. The model list no longer shows legacy entries.
- After a response fails or is stopped, queued messages that have not run yet are kept and shown as
  paused. Run `/queue` and press `c` to continue from the front of the queue; pending messages can
  also be edited, restored, or deleted. Sending a new message while paused offers to send it first
  and then continue the original queue, or to clear pending messages first; cancelling keeps your
  draft. Reopening the session shows the paused queue and waits for you to continue.
- In-TUI updates now run npm with MCode's own Node runtime and validate the new version's native
  modules with that exact runtime before activation, fixing startup failures after updating on
  machines whose system Node version differs. If validation fails, the previous version stays
  active.
- The macOS/Linux installer resolves the selected Node to its real path for install, launcher, and
  receipt, and re-checks native modules with that runtime on reruns. Broken same-version
  installations now enter a repair install automatically instead of being reported as healthy.

## 0.3.4 · 2026-09-06

### Improved

- On startup, when the selected model comes from the legacy custom provider, the TUI automatically
  switches to the same model on the official MiniMax provider.

### Fixed

- `/login` and `/logout` are always available. `/login` refreshes credentials with the server even
  when already signed in and keeps you signed in if a transient refresh fails; `/logout` safely does
  nothing when already signed out.
- When the server permanently rejects saved credentials, the TUI clears them and falls back to
  device authorization instead of looping on `/login` errors. Temporary or configuration errors no
  longer discard valid credentials.
- Service or resource failures now report the actual failure instead of asking you to sign in again;
  sign-in prompts appear only when signing in is really required.
- Domestic accounts sign in through the updated authentication endpoint.
- Draft recovery failures no longer interfere with typing or other user actions.
- Duplicate session history manifests are recovered automatically so session history keeps loading.

## 0.3.3 · 2026-09-05

### Improved

- Side conversation footers now name the view that the switch shortcut opens. Terminal.app on macOS
  displays the supported `Ctrl+-` shortcut for switching between main and side views.

### Fixed

- Signing in and out now synchronizes the running session's credentials immediately, including
  repeated sign-out requests, instead of waiting for background credential notifications.
- Content review can recover from an expired credential and retry once with a new credential. If
  recovery fails, the request remains blocked and prompts you to sign in again.

## 0.3.2 · 2026-09-04

### Added

- Added `/btw [question]` and `/side [question]` to ask follow-up questions in a temporary side
  conversation while the main task keeps running. Use `Ctrl+/` to switch views, `/parent` to return
  to the main view, or `Ctrl+C` in an empty side Composer to discard the side conversation.
- Side conversations inherit the main conversation's committed context and show its current task
  status. Tools that can modify data require explicit confirmation in every permission mode.
- Internal packages support a global `--env test|staging|prod` option for the current launch, with
  `pre` as an alias for `staging`. The selection survives login and update restarts without changing
  saved configuration or the package's update channel. Public packages do not expose this option.

### Improved

- Markdown headings, inline code, and links have clearer visual distinctions, with more readable
  syntax highlighting in terminals limited to 16 colors.

### Fixed

- Fixed input-method candidate window positioning in side conversations.
- Queue hints now follow custom keyboard shortcuts, including multiple or unbound shortcuts.
- Markdown links preserve nested formatting and restore the surrounding text style correctly.
- PR and MR links are now associated with the Session's actual workspace, avoiding links from
  another checkout.

## 0.3.1 · 2026-09-04

### Added

- TUI and Desktop now use the Shared OAuth Core for the same account session; Runtime and embedded
  `mcode-tools` consume short-lived access-token leases without reading refresh credentials.
- Managed `mcode-tools` packaging validates its version lock, package identity, lease protocol, and
  CLI SHA-256 before enabling the launcher, and remains fail-closed when validation fails.
- Added a unified `/tasks` center for Agent Team and Runtime background work, with a compact
  severity-aware summary above the Composer and drill-down into child Session transcripts.
- Added an opt-in machine-readable `[V]` status line and terminal result records for automation. The
  regular status line can also show the GitHub PR or GitLab MR for the current branch.
- Built-in Subagents can retain an explicitly enabled Web Search capability across Runtime startup
  and recovery.

### Improved

- Internal test and staging builds accept an explicit global `--lane <name>` for OAuth integration
  testing. Production builds reject the option, and MCode does not infer a lane from environment
  variables.
- The Composer now identifies Prompt, Command, and Skill input before submission, shows a localized
  empty-state hint, and treats text following no-argument slash commands as a regular prompt.
- Provider setup offers broader models.dev search, clearer model browsing, and safer API-key edits.
- Queue and Steer presentation now stays aligned with the active Turn through pauses, cancellation,
  recovery, and follow-up delivery.
- Model retries, Goal completion, and compaction report clearer progress and actual Provider token
  usage. Plan Review content remains scrollable in the Transcript.
- Installing MCode now exposes the managed `mcode-tools` command without requiring a TUI startup and
  keeps package-owned launchers clean across updates.

### Fixed

- Invalid grep regular expressions now return a structured, actionable Search failure instead of
  exposing ripgrep's raw parser error, including guidance for literal matching.
- Editing a Custom Provider invalidates stale connection-test status, so changed URLs, credentials,
  headers, and API formats are re-evaluated before their status is shown.
- Fixed Plugin Manager search results ignoring the Space toggle while preserving literal search
  spaces through `Shift+Space`.
- Fixed paused queues rejecting follow-up input, failed Steer cleanup overriding an already-started
  Turn, and pending Steer messages appearing at the wrong time.
- Fixed `/compact` autocomplete occasionally disappearing after Session creation, hidden model retry
  progress, and incomplete Goal completion or security-review guidance.
- Fixed new installs exposing the package-private Node runtime on `PATH` and tightened Windows
  delete command checks when shell redirection is present.

## 0.2.7 · 2026-08-28

### Improved

- Installer-managed updates now publish a complete versioned release and atomically switch new
  Sessions to it, so running Sessions can continue on the previous version without blocking
  activation. Update output also shows each stage and a heartbeat while the package manager is still
  working.
- While a response is running, `Alt+Enter` queues a follow-up and `Tab` remains dedicated to
  Composer completion; `Enter` continues to steer the active Turn.
- Welcome highlights and `/changelog` now select the packaged English or Simplified Chinese
  changelog from the system locale, with a deterministic English fallback.
- TUI Sessions now use a dedicated terminal prompt profile and no longer load Desktop `user.md`
  profile content, keeping terminal behavior isolated from Desktop-only instructions.

### Fixed

- Regular and Fullscreen rendering now preserve native scrollback and scroll positions when
  transient rows collapse, history is remeasured, or interaction chrome changes, avoiding cleared
  history, large blank gaps, replayed lines, and duplicate footer frames.
- Permission and Questionnaire panels remain fully visible above Goal and background-task rows, and
  large expanded Transcript histories only format the visible viewport plus overscan.
- User prompts keep their full-width highlight, compact first-message spacing, and terminal semantic
  markers without shifting the first rendered row.

## 0.2.6 · 2026-08-27

### Improved

- Bash approval prompts and transcripts now extract and highlight the actual command instead of
  rendering JSON wrappers and escaped characters as shell scripts.
- The `/checkin` hint now appears in the startup Tips rotation instead of the version highlights.
- Background work shows its summary plus up to three task rows above the Composer, with additional
  tasks summarized as `… N more`.

### Fixed

- Remaining usage credits are now displayed as whole numbers, matching the underlying credit unit.
- The first frame now refreshes the current terminal viewport instead of leaving the previous shell
  prompt visible.

## 0.2.5 · 2026-08-27

### Added

- `/sessions` is now the Session Center, with workspace or global search, switching, renaming,
  archiving, and restoration. Filters include `id:`, `path:`, `type:`, `status:`, and `model:`.
- Added `/history` for browsing the current Session input history, previewing and creating a branch,
  editing an earlier prompt, rewinding only the conversation, or rewinding both the conversation and
  files. It remains read-only while a response is running.
- Welcome randomly shows three highlights from the installed version. Added `/changelog` for viewing
  the complete packaged history in a read-only panel.
- Added a task panel above the Composer for live Agent Team and Runtime background-task status
  without rewriting Transcript history.
- Added `/checkin` for daily check-ins, streaks, total check-in days, and reward results inside the
  TUI.
- `/model` now lists and selects models from third-party Providers and guides users through Provider
  setup when needed.

### Improved

- `/context`, `/usage`, and `/status` now open as closable interaction panels without leaving
  entries in the Transcript or Session history.
- The status bar and usage panel can show the current Session cache-read ratio and avoid misleading
  ratios when the available statistics are incomplete.
- Queue and Steer status, targets, and recovery feedback are clearer. Queued messages can be
  selected as Steer targets, and queue ownership remains consistent across Session switches,
  cancellation, and recovery.
- While a response is running, commands that create, switch, rename, archive, branch, rewind, edit,
  or compact Sessions are hidden and rejected. Safe read-only history, Queue, Steer, and Stop
  actions remain available.
- Approval prompts and Tool summaries use consistent shell-semantic command highlighting for easier
  reading of long commands.
- Coding and Work modes preserve Markdown link labels and targets as clickable links instead of
  incorrectly rendering them as inline code.
- Regular-mode streaming updates, theme changes, and Surface switches perform fewer full redraws.
  Long-Session Inspector formatting is limited to content near the current viewport.
- Production bundles split startup code and defer nonessential resources, reducing version-query,
  first-frame, and message-ready latency.
- Long Sessions consistently compact accumulated ToolResult content while retaining recoverable
  original output, reducing context usage and repeated trimming.
- The TUI keeps a bounded, redacted local record of abnormal exits and lifecycle failures and
  uploads it after sign-in. Collection or upload failures never block startup, shutdown, or normal
  interaction.

### Fixed

- Fixed Regular mode replaying the full Transcript during live updates, which could damage native
  terminal scrollback or make history jump.
- Fixed duplicate redraws and premature cleanup completion during shutdown, updates, returns from an
  external editor, and terminal restoration.
- Fixed terminal or autocomplete subprocess EOF incorrectly terminating the TUI or losing the first
  stop reason.
- Fixed Session history actions, queued messages, and background tasks being projected into the
  wrong context after asynchronous responses, recovery, or Session switches.
- Fixed built-in Agents without an explicit model failing to inherit the current Session model, and
  explicit routing for Goal verifiers and other subtasks being overwritten by Agent configuration.
- Fixed legacy `main` or `mavis` Agent data preventing Runtime startup.
- Fixed `/fork` offering worktree isolation when the current repository could not safely create it
  and failing only after selection.
- Fixed MiniMax Plugin Hooks receiving incorrect Tool names or input shapes, which broke Hook
  matching and input rewriting.
- Fixed built-in Matrix tools using the wrong authentication method for managed services.
- Fixed interrupted, repeated, or failed install/update attempts leaving incomplete versions, with
  recovery from the transaction record.

## 0.2.4 · 2026-08-24

### Added

- `mcode acp` expands the Session control plane with Session fork, mode and configuration switching,
  Queue/Steer, Goal, and delegation while preserving ownership through rebinding, cancellation,
  permissions, and questionnaires.
- Installed Plugin Skills are directly searchable and invokable through `/`.
- Added lifecycle Hooks compatible with the Plugin format, including Runtime compatibility handling.
- Goal supports runtime budgets, automatic settlement, and independent verification; Ask shows a
  countdown before automatic continuation.
- `mcode exec` now emits structured events and output for automation workflows.
- Press Ctrl+U to continue the latest Codex Session.

### Improved

- Startup shows Server loading state and blocks message submission until Runtime is ready. Startup
  animation and feature pages follow the active TUI mode.
- The idle Composer displays operating tips.
- Pasted absolute image paths use short placeholders. Agent Team rows remain stable during updates,
  and long Bash/background tasks provide clearer progress.
- Long-session compaction prefers Tool-result trimming that saves at least 70% of context, while
  background-task reminder deduplication and read counts are more stable.

### Fixed

- Bounded the retained input/detail size of each Tool Transcript entry, preserving the beginning,
  end, and original byte count for oversized payloads.
- Fixed legacy BYOK Provider, Session, and Custom Agent configuration interfering with migration or
  blocking Runtime startup.
- Consolidated Permission Core as the deterministic policy owner. Command-level denial remains
  fail-closed; provably safe literal deletion commands on Windows use fixed targets, while complex
  or unprovable commands remain denied.
- Fixed pending updates inside an npm prefix failing to resume.
- Fixed local timezone changes altering canonical Session history paths and tightened Host-failure
  and Fork history-retention boundaries.
- Fixed compaction failures after model context changes and lost Subagent state at Compact
  checkpoints.

## 0.2.3 · 2026-08-22

### Added

- Added `/export [path.md]` to export the complete current Session history as Markdown, with
  workspace-relative paths, collision-safe suffixes, credential redaction, `0600` permissions, and
  clickable local file links.
- The model picker groups by Provider and searches Provider, model name, display name, variant, and
  `provider/model`, with Backspace, Delete, cursor movement, and a complete model catalog.

### Improved

- `/rename` without arguments opens Session Manager with the current Session selected. Permission,
  Plan Review, Questionnaire, and similar interactions now share consistent nested-input focus,
  cancellation, failure feedback, and recovery.
- Ctrl+C exit confirmation now stays armed until the next press. Clearing a Draft can be undone with
  Ctrl+Z without a fixed 500 ms window.
- Startup defers nonessential dependencies.
- The MiniMax Code product-knowledge Skill is now a top-level router with trusted region context and
  topic-specific references for accounts, Agents, extensions, workflows, and more.

### Fixed

- Fixed history finalization after in-turn compaction referencing stale identity and causing
  reconciliation errors in long-running Sessions.
- Fixed `tool_trim` rewriting persisted user messages and failing the Turn; original user payloads
  are retained.
- Fixed `mcode update` parsing npm responses that contain a single-element version array.
- Fixed settlement consistency when run results, Agent Team events, and Runtime events arrive after
  reconnects, as duplicates, or out of order.

## 0.2.2 · 2026-08-21

### Added

- Added `/rewind` and `/edit` for selecting a history range, previewing changes, and editing before
  resubmission. `/fork`, attachments, and Draft recovery share the Runtime Session contract.

### Improved

- `/update` reports the real number of blocking MCode sessions and waits for older processes to exit
  safely instead of abandoning activation after a fixed timeout.
- Slash Review switches to a compact Git-discovery prompt when context is tight, preserving review
  output and recovery paths.

### Fixed

- Fixed completed Agent Team subtasks continuing to accumulate elapsed time after restoring a
  historical Session.
- Fixed terminal EOF being reported as abnormal and cleanup steps sharing one timeout that prevented
  later resources from closing.
- Fixed legacy turn leases surviving restarts and blocking future Session work.

## 0.2.1 · 2026-08-20

### Improved

- `/settings` shows the actual Regular and Fullscreen layouts. Arrow keys move focus and the
  selection is applied only after confirmation.

### Fixed

- Fixed Fullscreen Composer input lagging one frame and requiring another keystroke to display the
  previous character.

## 0.2.0 · 2026-08-20

### Added

- Rebuilt terminal rendering and input around consistent Regular/Fullscreen, Markdown, Unicode,
  image, keyboard, mouse, search, and resize behavior.
- Permission requests now use complete approval cards that show commands, files, matching rules, and
  risk, with once, Session, and deny choices. Cards remain open until Runtime confirms the result.
- `/copy` in SSH sessions can write to the local clipboard through terminal protocols, and
  completion notifications are deduplicated according to terminal capabilities.
- Added `sessionTitle.enabled` to disable Runtime model requests for Session titles.

### Improved

- Redesigned `/context`, `/usage`, and `/status` to show context composition, token usage, model,
  reasoning effort, Compaction, and run state through clear capacity, ratio, and status hierarchy.
- Runtime dynamically adjusts output budgets and Compact thresholds from remaining context, avoiding
  premature compaction while reserving safe output space for each turn.
- Long tasks with incomplete Todos recheck progress on the assistant-iteration cadence, reducing
  forgotten remaining steps.
- Project Skills correctly enter TUI Slash Command completion. MCP Server cold starts remain in a
  starting state instead of being reported as failed after the first query timeout.
- Fullscreen scrolling, search, selection, and tail follow share one viewport. Switching between
  Regular and Fullscreen preserves Runtime, Session, Draft, attachments, and blocked interactions.

### Fixed

- Fixed the Composer being clipped when Slash Command completion or feature lists expand in
  Fullscreen, and requiring another keystroke after closing.
- Fixed Fullscreen AskUser covering the latest message and namespaced AskUser Tool completion
  leaking into the Transcript.
- Fixed Tool-detail toggles jumping the viewport to the top during streaming. Windows image paste
  now prefers `Alt+V`, while `Ctrl+Z` provides Editor/Draft undo without conflicting with Windows
  Terminal zoom.
- Fixed the Composer remaining unusable after editing a Draft through `Ctrl+G` in PowerShell and
  closing the external editor.
- Fixed Runtime status updates interrupting Regular-mode Slash Command candidates so the first `/`
  showed nothing and later input lagged behind suggestions.
- Fixed long AskUser, Queue, and Plan viewer content being clipped in Regular mode.
- Unified Settings, AskUser, and similar Composer replacement with Pi mount-state semantics,
  preventing unusable input flashes during empty transition frames and stale content after
  interactions.
- Fixed completed background Subagents reusing the previous Query collapse and timing state, and
  `/review` queued-message sources failing to reconcile with their bubbles.
- Fixed invalid Workspaces blocking the current Session when accelerated indexing was enabled.
- Fixed Windows local-file tools disagreeing on Read-Before-Write path identity and installers
  mistaking `mcode.ps1` for the launcher in PowerShell.
- Fixed `/update` replacing files in place under the npm prefix and colliding with locked native
  modules; updates now use isolated staging and atomic activation.

## 0.1.6 · 2026-08-19

### Fixed

- Fixed long-running Matrix tools such as image generation, image search/download, reverse image
  search, video, and audio failing with `fetch failed` on Node.js 26.

## 0.1.5 · 2026-08-19

### Added

- Added `/retry` to resend retained messages after Provider or network failures, continue incomplete
  requests in restored Sessions, and resume blocked Goals.
- The status bar can select and order workspace, Session, Git, model, reasoning effort, context, and
  other fields, including current run state.

### Improved

- Provider, network, authentication, and rate-limit errors provide clearer causes and next steps.
  Automatic retries show progress, and failure context survives Session switches and restoration.
- MCP Server cold starts remain in a starting state instead of being reported as failed after the
  initial status timeout.
- Model and reasoning effort are applied before the first request. BYOK connectivity checks and
  Codex OAuth proxy behavior are more accurate.
- Installers safely reuse a compatible system Node.js, preserve the existing PATH, and support an
  explicitly selected and verified mainland China download mirror.

### Fixed

- Fixed drag-selecting and copying messages in PowerShell or Windows Terminal clearing the Composer
  Draft.
- Fixed `/quit` being restored into the Composer Draft and Session restoration accidentally sending
  queued messages.
- Fixed duplicate message display after image paste, Goal inline attachments failing to start, and
  elapsed time disappearing after history pagination.
- Improved Windows launcher path escaping and compatibility across partial install and update
  scenarios.

## 0.1.4 · 2026-08-18

### Added

- Added `/goal` for creating, viewing, and managing the current Session Goal, including status,
  progress, and elapsed time consistent with Desktop and Runtime semantics.
- Added Plugin management through `mcode plugin` and the interactive Plugin manager for browsing,
  installing, enabling, disabling, and removing official or local Plugins.
- Expanded `/provider` and `/model` for viewing and testing Providers, switching between MiniMax
  OAuth and API Key, and selecting a model and reasoning effort reflected in the status bar and
  `/status`.
- Expanded ACP and continuous collaboration with persistent Session listing, loading, restoration,
  and closing. Running work can Queue follow-ups and steer the current Draft or next queued message
  without `/new` breaking Session identity.

### Improved

- Unified mouse-wheel, `PgUp`/`PgDn`, drag selection, and copy behavior. Selections remain anchored
  while scrolling and support drag autoscroll; non-TTY and compatible terminals retain native
  scrollback.
- Added visual `/context` and `/usage` information for context window, token composition, Session
  usage, and Compaction state.
- Tool calls, Skill completion, and Queue messages update sooner. Generated-file receipts use clear
  clickable paths that open the file or directory.
- Permission, Questionnaire, and Compaction requests share the Runtime contract, reducing lost or
  duplicate waiting-state requests.

### Fixed

- Fixed copy offsets while scrolling a drag selection and delayed display of queued messages.
- Fixed built-in Matrix tools being incorrectly trimmed when the `mcode-tools` switch was enabled.
- Fixed image paste on Windows and WSL and cross-platform generated-file path display.

## 0.1.3 · 2026-08-17

### Added

- ACP editor integrations can reopen or continue an earlier Session after restart, with fixes for
  `/new` causing Session mismatches.
- `mcode exec` JSON output includes the model actually used for usage analysis.
- Added `/copy` to copy the latest Assistant response to the system clipboard as Markdown, with
  clear feedback and a manual-copy path when no response or clipboard is available.

### Improved

- Session titles are more accurate, with clearer Tool calls and Skill completion.
- macOS scrolling shortcuts now use `Fn` labels that match physical keyboards.

### Fixed

- MiniMax API Key users can start conversations without signing in.
- Fixed extra text attaching to delivered file paths and frequent Composer cursor/border flicker.
- Improved WSL sign-in and Windows PowerShell installer compatibility.
