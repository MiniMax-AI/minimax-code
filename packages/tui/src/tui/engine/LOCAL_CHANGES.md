# MCode TUI Engine local changes

This ledger starts at the exact Pi source baseline recorded in `BASELINE.json`. It records every
MCode-owned difference from that baseline.

| ID   | Origin                 | Scope                                                                   | Change                                                                                                                                                                                          | Behavior impact                                                                                                                                   | Evidence                                                                                   |
| ---- | ---------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| L001 | Initial import         | all upstream TypeScript files                                           | Rewrite relative `.ts` module specifiers to `.js` for NodeNext.                                                                                                                                 | none                                                                                                                                              | `BASELINE.json`; baseline verifier                                                         |
| L002 | Initial import         | source ownership                                                        | Store the adapted Pi snapshot in MCode `engine/`.                                                                                                                                               | none                                                                                                                                              | source inventory                                                                           |
| L003 | Initial import         | product import boundary                                                 | Add `public.ts` as the only product-facing engine import entry.                                                                                                                                 | none                                                                                                                                              | source boundary check                                                                      |
| L004 | Initial import         | provenance                                                              | Record upstream identity, per-file hashes and the adapted tree digest.                                                                                                                          | none                                                                                                                                              | baseline verifier                                                                          |
| L005 | Initial import         | TypeScript contract                                                     | Apply only the type-level changes required by the shared ES2022 strict MCode build.                                                                                                             | none intended                                                                                                                                     | unified typecheck/build                                                                    |
| L006 | Runtime integration    | `public.ts` utility surface                                             | Export current Pi key, text and layout utilities through the product-facing barrel so product adapters can reuse Engine behavior without importing implementation modules.                      | Product input, text layout and regular feature viewport allocation use the canonical Pi Engine implementation.                                    | key/width/Markdown/editor corpus; regular feature renderer tests                           |
| L007 | Product rendering      | `components/markdown.ts` product hooks                                  | Add compact plain fenced-code chrome and terminal `<br>` semantics so MCode can preserve its visual contract without a second Markdown implementation.                                          | MCode keeps its compact code presentation while inheriting Pi Markdown, LaTeX and terminal-image behavior.                                        | Engine Markdown corpus; code-block and Transcript focused tests                            |
| L008 | Product input          | `components/input.ts` and `components/select-list.ts` product hooks     | Add configurable prompt/paste transform/mask plus product filtering and bounded wrapped descriptions so the superseded MCode copies can be deleted.                                             | Product search, secret input and decision lists use the Pi Engine implementations without losing MCode presentation behavior.                     | Input, SelectList, decision-picker and interaction focused tests                           |
| L009 | Editor integration     | `components/editor.ts` generic adapter hooks and `index.ts` type export | Add serializable state capture/restore, range replacement, paste interception, autocomplete telemetry and undo extension state so the duplicate MCode editing state machine can be deleted.     | All generic editing behavior now executes in Pi Editor; the product wrapper owns only Draft persistence and attachment identity.                  | Complete Pi Editor corpus; Engine delta test; product Draft/attachment/failed-submit tests |
| L011 | Fullscreen interaction | `layout.ts`, `tui-alt-screen.ts` and `public.ts` mouse dispatch         | Route SGR press, drag and release events through the rendered Pi layout before Alt text selection, using layout-local coordinates and deepest-target precedence.                                | Fullscreen product interactions such as Plan Review remain mouse-operable without restoring the deleted product-owned selection or renderer path. | Alt renderer integration; Chat layout; Inline panel; Plan Review mouse tests               |
| L013 | Pi maintenance         | `components/text.ts` and `components/markdown.ts`                       | Adopt Pi post-0.84.2 fixes for adaptive narrow-width padding and wrapped table style restoration.                                                                                               | Narrow panes stay within terminal width, and wrapped links do not leak styles into table borders or adjacent cells.                               | Engine local-delta narrow-width regression; Pi Markdown corpus                             |
| L014 | Native packaging       | `native-module-path.ts`, `native-modifiers.ts` and `terminal.ts`        | Resolve native helpers from the installed `@minimax/code` package root before standalone archive fallbacks.                                                                                     | Packaged Apple Terminal and Windows modifier/VT helpers load from the actual release layout.                                                      | Native candidate unit contract; package layout inspection                                  |
| L015 | Render scheduling      | `tui.ts`                                                                | Expose Pi's existing immediate scheduler separately from the destructive `force` reset path.                                                                                                    | Product interactions remain immediate without resetting differential state or clearing native scrollback.                                         | Engine local-delta immediate-render regression; Surface Host focused tests                 |
| L016 | Process resilience     | `autocomplete.ts` fd child output streams                               | Handle stdout/stderr stream errors at the file-autocomplete owner, terminate the failed child and resolve the scan with no suggestions.                                                         | A broken background fd pipe cannot escalate through `uncaughtException` and stop the active TUI Session.                                          | `tui-autocomplete-process-streams.test.ts`; process-guard focused tests                    |
| L017 | Pi maintenance         | `tui-main-screen.ts`                                                    | Stream full and differential renders through Pi's bounded terminal writer instead of constructing one unbounded output string (Pi `6c4f360264397c59801f6da2bdac13e3b1fcbe91`).                  | Large regular-mode renders preserve output order without exceeding V8's maximum string length.                                                    | Pi 0.84.4 render regression; bounded-write focused test                                    |
| L018 | Pi maintenance         | `autocomplete.ts`                                                       | Search direct children separately, merge them with recursive matches, and sort equal-score results by depth, length, then path (Pi `b37ebb7f22ec1a8fbf882366dc20ae6d6010a6e2`).                 | Direct workspace paths remain visible and stable before deeply nested matches when recursive results are abundant.                                | Pi 0.84.4 autocomplete regression; autocomplete focused test                               |
| L019 | Pi maintenance         | `tui-alt-screen.ts`                                                     | Treat `/` and `-` as selectable word joiners during fullscreen double-click selection (Pi `1ac6128e66bd44668b58db773c2a76c29163ade5`).                                                          | Paths and kebab-case tokens are selected as complete words.                                                                                       | Pi 0.84.4 fullscreen selection regression; selection focused test                          |
| L020 | Pi compatibility       | `tui-alt-screen.ts`                                                     | Add `copyOnSelect`, active-selection detection and explicit active-selection clipboard helpers while keeping automatic copy enabled by default (Pi `4e494929998d6bc4fccf75e0a233f727db4b70ee`). | Hosts can opt out of clipboard side effects or trigger copy explicitly without changing the default fullscreen behavior.                          | Pi 0.84.4 fullscreen copy API; selection focused test                                      |
| L021 | Pi capability          | `terminal-image.ts` and `index.ts`                                      | Add Pi-compatible environment and host overrides for image protocol, true-color and hyperlink capability detection (Pi `e86823096c5bad39e1ca282ec24bc5eb9bec745b`).                             | QA and hosts can force deterministic terminal capability behavior while conservative auto-detection remains the default.                          | Pi 0.84.4 capability override API; capability focused test                                 |
| L022 | 产品输入               | `components/editor.ts`                                                  | 增加仅用于展示的空 Editor placeholder 选项，让产品文案复用标准的光标、宽度和 padding 渲染。                                                                                                     | MCode 可在不把 placeholder 写入可编辑 Draft、也不复制 Engine 布局逻辑的前提下引导首次输入。                                                       | 产品 Editor 行为测试与 TUI 应用聚焦测试                                                    |
| L023 | 终端主题跟随           | `terminal-colors.ts` 和 `tui.ts`                                        | 新增按块扫描的 OSC 11 回包与 DEC 2031 上报提取函数，并改为分发剥离这些序列之后剩余的输入，替代整块丢弃。                                                                                        | 会话中途的终端明暗切换即使回包和普通输入粘在同一个 read chunk 里也能被识别，且同块内的按键不再被吞掉。                                            | `tui-terminal-color-sequences.test.ts`；上游锚定解析用例保持不变                           |
| L029 | 产品可读性             | `components/markdown.ts`                                                | 链接标签在独立上下文内渲染，防止正文或标题的内层 ANSI 前景色覆盖链接样式。                                                                                                                      | 保留嵌套加粗、斜体和行内代码；链接结束后恢复外层样式，换行和表格保持链接语义。                                                                    | `tui-markdown-readability.test.ts`；Engine Markdown corpus                                 |
| L024 | 产品输入               | `keys.ts`                                                               | 登记传统终端中 `Ctrl+/` 与 `Ctrl+_` 共用 `0x1F` 的最小键码兼容改动，满足 `/btw` 侧会话切换快捷键契约。                                                                                          | 传统终端可匹配 `Ctrl+/`；kitty 和 modifyOtherKeys 终端继续使用可区分的键序列。                                                                    | `tui-keybindings.test.ts`；baseline verifier                                               |
| L025 | 长会话搜索             | `alt-screen-search.ts` and `tui-alt-screen.ts`                          | 在活动搜索中复用 corpus 与命中，内容及宽度变化失效。                                                                                                                                            | 重复跳转不重新构建 Unicode 坐标。                                                                                                                 | `tui-search-index.test.ts`                                                                 |
| L026 | 流式展示               | `components/markdown.ts`                                                | 缓存稳定块，保留两个尾部块，引用定义回退全文。                                                                                                                                                  | 保持逐字符 canonical 输出并降低长回复重复解析成本。                                                                                               | `tui-markdown-stream.test.ts`；Pi Markdown corpus                                          |
| L027 | 连续缩放               | `tui.ts` and `tui-main-screen.ts`                                       | 增加 resize hook，可见尾部立即绘制，150ms 后重放历史。                                                                                                                                          | 缩放时输入继续可见，稳定及退出时恢复有序历史。                                                                                                    | `tui-resize-replay.test.ts`；Pi render/shrink corpus                                       |
| L028 | 通知焦点               | `terminal.ts` and `tui.ts`                                              | 记录焦点报告并向 viewport listener 转发，编辑器不接收焦点序列。                                                                                                                                 | 产品可配置焦点抑制；cmux 仍由 Host 判断焦点。                                                                                                     | `tui-terminal-focus.test.ts`；`tui-terminal-notifications.test.ts`                         |

| L030 | Shell 补全 | `autocomplete.ts` 和 `components/editor.ts` | 增加可选
`shouldAutoTriggerCompletion` 回调与候选 `applyOnEnter`
策略，由提供方决定自动触发和 Enter 填入行为。 |
Shell 输入时不自动弹出候选，Tab 打开补全或填入选中项，Enter 始终提交当前文本；已打开的菜单继续随输入过滤；强制补全上下文失效时立即取消请求并清空菜单，覆盖删除 Shell 标记和空命令名前缀；/ 和 @ 沿用默认触发行为。 |
`tui-bash-autocomplete.test.ts`、产品 Editor 行为测试和上游 Editor 测试 |

`L010` was retired after the ownership review. cmux owns focused-surface notification suppression
and does not provide a reliable product-level focus contract through `CSI 1004`; gating notification
emission on that signal could suppress every completion. The Engine focus changes were removed,
returning `terminal.ts` to the exact Pi baseline and leaving Pi Alt's existing focus/mouse behavior
unchanged. 该历史决定在 cmux 中继续有效。L028 仅为其他终端提供可配置焦点策略，cmux 不使用该信号抑制通知。

The superseded custom Kernel, logical Main document, renderer lifecycle split, custom terminal,
custom scheduler and Engine preview Host were removed during the Pi reset. They are not part of the
fork contract and must not be reintroduced as compatibility infrastructure.

Future entries must include:

- the concrete MCode product contract that Pi cannot satisfy;
- the smallest source difference needed;
- user-visible behavior impact;
- focused evidence;
- the condition under which the difference can be removed.

Pi-specific environment variables, symbol names and package-layout assumptions remain unchanged from
the imported Pi baseline. Product integration should pass supported constructor options first. A Pi
source change is allowed only after a real MCode integration problem is demonstrated.

`L011` can be removed once the selected Pi baseline exposes equivalent layout-targeted component
mouse dispatch and MCode has migrated to that upstream contract.

`L016` can be removed once the selected Pi baseline contains equivalent child stdout/stderr error
containment for fd-backed autocomplete.

`L017` can be removed once the selected Pi baseline contains the bounded terminal writer and MCode
no longer needs the NodeNext-adapted copy of that implementation.

`L018` can be removed once the selected Pi baseline orders direct and recursive autocomplete matches
with the same depth, length and path tie-breakers.

`L019` can be removed once the selected Pi baseline treats path and kebab-case separators as word
selection joiners.

`L020` can be removed once the selected Pi baseline exposes the same fullscreen selection-copy
options and helpers used by MCode hosts.

`L021` can be removed once the selected Pi baseline exposes equivalent host and environment
capability overrides and MCode no longer needs a product-facing Engine export for them.

`L022` 的 placeholder 支持单帧 `render(width, placeholder)` 覆盖，未传入时仍使用构造选项的默认文案。
`/btw`
只传入展示文案，不再切片覆写 Editor 已渲染的输入行，避免截断 padding 后的零宽光标标记；Draft、历史和提交文本不受影响。证据：`tui-composer-cursor.test.ts`
的 regular/fullscreen 终端光标回归与 `editor-behavior.test.ts` 的单帧占位文案契约。

当所选 Pi 基线提供等价的仅展示 Editor placeholder 及单帧覆盖后，可移除 `L022`。

当所选 Pi 基线在读入块内定位 OSC 11 回包与 DEC 2031 上报、并继续分发剩余输入后，可移除
`L023`。当所选 Pi 基线提供等价的链接样式上下文后，可移除 `L029`。

当所选 Pi 基线原生支持传统终端的 `Ctrl+/` 键码匹配后，可移除 `L024`。

L025–L028 在所选 Pi 基线提供相同的索引缓存、增量 Markdown、缩放重放及可选焦点报告契约时可移除。

当所选 Pi 基线提供等价的上下文触发回调和 Enter 补全策略后，可移除 `L030`。

## L031：焦点面板的键盘分页归属

- 产品契约：changelog 等独立阅读器按真实窗口高度绘制固定标题和底栏，并自行滚动正文。外层 fullscreen 预先消费 PgUp/PgDn 会导致按键无效。
- 最小差异：Component 增加可选
  `handlesViewportKeys`；TuiAltScreen 在处理键盘视口导航前检查焦点组件的声明。没有声明时保留原处理方式，鼠标与全局搜索行为不变。
- 用户影响：固定边框面板的分页作用于内容，不再被外层空视口吞掉。
- 证据：`tui-chat-layout.test.ts`
  使用 VirtualTerminal 发送实际 PgDn/PgUp 序列；`tui-alt-screen.test.ts`
  验证默认滚动行为；构建 CLI 的 regular/fullscreen PTY 验证 changelog 40×12 下行数从 1–5 变为 5–9。
- 移除条件：所选 Pi 基线提供等价的焦点组件键盘导航所有权契约，并且 MCode 已迁移。

## L032：命令参数连续补全

- 产品契约：`/plan`、`/permission`、`/advisor`、`/goal`
  的参数需要在命令补全或输入空格后立即可见，选择参数只填写草稿；显式声明 `submitOnEnter: true`
  的选择器命令（`/advisor`、`/permission`）在命令菜单按 Enter 直接执行裸命令，其余带参命令（如
  `/plan`、`/goal` 及插件命令）按 Enter 仍展开参数；Tab 不能在命令后的空格处被文件触发门禁拦截。
- 最小差异：`autocomplete.ts` 给命令名候选标记 `continueCompletion` 与显式 `submitOnEnter`（与
  `argumentHint` 文案解耦），给 slash 结果标记 `kind`，通过已有 `shouldAutoTriggerCompletion`
  声明参数上下文；参数回调异常或取消时返回空结果。`components/editor.ts`
  在 Tab 接受标记候选后续查，Enter 对未声明 `submitOnEnter` 的带参命令续查、对 `submitOnEnter`
  命令直接提交，显式 Tab 复用提供方声明的参数上下文。
- 用户影响：命令名到参数可连续 Tab；选择器类命令回车直达面板，状态变更或必填参数命令回车继续选参；接受参数与提交独立；没有参数候选的命令、文件引用和 Shell 的原有行为保留。
- 聚焦证据：`test/unit/tui-command-argument-autocomplete.test.ts` 覆盖产品装配、别名、参数说明、Tab
  / Enter /
  Esc、光标后缀、slash 参数、失败与延迟结果；既有文件、Shell、Editor、catalog、active-run-flow 及上游 Editor
  / autocomplete 测试验证兼容性。
- 移除条件：所选 Pi 基线支持相同的候选阶段与命令参数连续补全后迁回上游实现；产品命令及 Runtime 数据继续归产品目录。

## L033：常规模式剥离 OSC 133 导航标记

- 产品契约：OSC 133 A/B/C zone 仅用于内部消息导航；常规模式不得将这些标记写入真实终端。
- 最小差异：`tui-main-screen.ts`
  在差分比较前剥离每行开头的 zone 前缀，保证首帧、差分重绘和历史行缓存均不包含标记。Fullscreen 保留既有处理。
- 用户影响：避免 iTerm2 等终端按每条消息绘制左侧箭头、命令条，以及差分重绘时的光标干扰。
- 聚焦证据：`test/unit/tui-engine-local-deltas.test.ts` 验证常规模式首帧和差分写出不含 OSC
  133；已有渲染测试验证正常消息和滚动。
- 移除条件：所选 Pi 基线提供等价的常规模式内部导航标记清理后，迁回上游实现。

## L035: Fullscreen scrollbar track interaction

- 来源：drowzeys 在 [公开 issue #216](https://github.com/MiniMax-AI/minimax-code/issues/216) 提供的
  [MIT commit 0b24a777](https://github.com/drowzeys/minimax-code/commit/0b24a7778741fda335a9a2074464c69911feb1aa)，由公开 PR
  #224 调整并合入。
- 产品契约：Fullscreen
  Transcript 常驻滚动条，保留三列点击区；点击轨道居中跳转后可继续拖动，点击滑块保留抓取位置。
- 最小差异：`components/scroll-view.ts` 新增
  `scrollbarGutter`，默认一列；窄终端至少保留一列正文。`tui-alt-screen.ts`
  仅在预留区扩大命中范围，overlay 接收鼠标时取消拖动；`layout.ts` 保持 Pi 基线。
- 适配：原贡献扩大命中范围会吞掉正文点击；预留 gutter 保护正文和文字选择。`chat-layout.ts`
  显式启用三列。
- 内部适配：正文按扣除 gutter 后的宽度排版，footer 继续使用完整宽度并复用同帧结果，避免反复渲染 footer。
- 聚焦证据：`test/unit/tui-chat-layout.test.ts`
  验证各宽度 footer 每帧只渲染一次；`test/unit/tui-scrollbar-interaction.test.ts`
  用 VirtualTerminal 验证 SGR 点击、拖动、释放、滚轮、窄终端、文字选择、overlay 和实际 ChatLayout。
- 移除条件：Pi 基线提供等价的预留区交互后迁回上游实现。

## L036: Preserve scrollback boundaries on redraw

- Source: MiniMax-AI/minimax-code#243 (`a2f0af6`), public `v0.5.0`.
- Keep the previous viewport origin when a document shrinks, and paint growing rows before they
  scroll out. Rebuild when no logical rows remain addressable or a shrink changes the text of the
  scrolled prefix; pending resize replay retains its temporary tail view.
- Validation: `tui-engine-local-deltas.test.ts`, `tui-transcript-view.test.ts`, and the engine
  baseline contract. The Pi baseline itself is unchanged.
- 已上滚的读者：最近没有用户输入时，重建（输出驱动的临时布局收缩、已滚出正文被改变或删除、收缩越过上一视口）先原地重绘屏幕，并推迟到下一次用户输入（见 L048）；resize 与输入驱动的重建仍立即执行。

Internal adaptation: a collapse that changes already-scrolled text must rebuild the projection, so
the folded Thinking summary and every Composer row remain visible. Tail-only shrink and style-only
prefix changes still preserve native scrollback, except for the addressable text-only shrink covered
by L040. Product renderer, Pi transient-component, and local-delta regressions cover both paths.

普通模式文档收起后，如果填满视口需要重新显示已经进入原生滚动历史的行，必须清理并重建完整会话投影：既不能只重放尾部造成重复，也不能用空白代替本应显示的正文。重建后浮层继续按对齐后的文档尾部定位，关闭
`/tasks`
恢复完整聊天画面；长对话从 running 转 idle 时输入框和状态栏仍在底部。行数未缩短的普通状态更新继续仅重绘可见区域。

`tui-background-work-panel.test.ts` 与 `tui-engine-local-deltas.test.ts`
使用真实 Tasks 面板和 xterm 回放，覆盖收起后整屏内容、任务列表导航、打开后立即返回、后台增长、缩放与历史唯一性。此边界会重建当前会话滚动历史，不能保证保留启动 TUI 前已有的终端历史；窗口缩放沿用现有稳定后重放机制。

## L037: 无框定的多行粘贴

- 来源：公开 PR #268（`3c5d18f`）。纯文本单个 stdin
  chunk 在换行后仍有正文时整体作为 paste，不将 CR 拆成提交；普通 text +
  Enter、控制序列和跨 chunk 输入仍沿用原有解析。
- 验证：`tui-terminal-text-paste.test.ts`，不宣称所有终端粘贴方式都具备无歧义 framing。

## L038: Windows IME 光标与同步帧

- 来源：公开 PR
  #271（`ff415b1`）。帧呈现前恢复输入光标位置和显隐；Windows 默认保留硬件光标，显式配置和
  `PI_HARDWARE_CURSOR` 优先。
- 验证：`tui-ime-cursor.test.ts`；真实 Windows/ConPTY 输入法仍需客户端验收。

## L039: 队列回合更新已滚出正文

- 来源：公开 PR
  #274（`89c930a`）。不仅收缩，在高度增长时已滚出正文改变也重建完整投影，防止旧队列提示与新正文拼接。仅 ANSI 样式变化仍保留 scrollback。
- #257 的完整视口与历史提示修复已在 release train；用通用已滚出正文检测替代 L036 的收缩专用检测。
- 验证：`tui-engine-local-deltas.test.ts`、`tui-app.test.ts`、产品 renderer 及 Pi
  `tui-render.test.ts`。

## L040: 可见内容收缩时保留原生滚动

- 来源：公开 PR
  #306（`01c8aed`）。常规模式长对话在终端已上滚时结束回合，清理可见活动行会触发原生历史清理与重放，在受影响终端里
  `ESC[3J`
  把视口钉回会话开头。改为在仅可见文本收缩时把释放的行吸收到当前屏幕顶部，Composer 仍在底部，后续输出先复用这段空间。
- 同尺寸的重复 resize 通知直接忽略，不取消待执行的真实 resize 重放；历史文本替换/删除、真实缩放、浮层和图片重排仍走原有结构重建路径（最近无输入时推迟到下一次按键，见 L048），避免排队回合历史重复或残留。临时布局标记发生变化时按 L043 恢复已释放的聊天行。
- 验证：`tui-engine-local-deltas.test.ts` 用 xterm host
  scroll 独立于硬件光标复现修复前跳到第 0 行，覆盖 1/8/30 行收缩、冗余 resize、输入位置稳定、空间回收、历史纠正后的重建，以及真实 app 的流式回合生命周期。真实 Windows
  Terminal 与 UU Remote 仍需单独验收；不宣称修复 UU 独有的输入丢失上报或所有会重置滚动的结构性重建。

## L041: 可见区域重绘时原地擦除

- 来源：公开 PR #309（`c0cf055cc5551a47efde33330df407b606cfacba`）。Apple Terminal 会在 `ESC[2J`
  清屏时将旧屏幕存入原生滚动历史，导致仅样式变化等可见区域重绘残留旧 Composer、状态栏和重复正文。
- 最小改动：仅可见区域重绘先将光标归位，用不触发滚屏的 cursor-down 逐行执行
  `EL 2`，再归位绘制。历史文本结构变化与真实缩放稳定后的完整重建仍沿用原有清屏和历史重放路径。
- 验证：`tui-engine-local-deltas.test.ts`
  覆盖 xterm 和清屏保存历史的终端模型，检查历史样式变化、同时增长、短文档收缩、后续差分输出、宿主滚动及缩放预览和重放；同时运行 IME 光标与 Engine
  contract 测试。
- 验证边界：公开 PR 提供了原生 Apple
  Terminal 的合成渲染输出回放证据；本次迁移只在本地运行自动化回归，不将其视为真实模型或所有终端客户端验收。
- 删除条件：所选 Pi 基线提供等价的可见区域原地擦除，且不会向原生滚动历史留下旧行。

## L042: 合并同步提交帧

- 来源：公开 PR #329（`cf66c7f`）。提交下一条消息时，立即清除上一回合的中断时长。
- 最小差异：在焦点组件处理按键之前安排常规输入渲染；提交期间的同步 `renderNow()`
  清除这次待处理请求，避免同一帧重复渲染。
- 验证：`tui-app.test.ts` 覆盖中断后再次提交的可见帧；`tui-engine-local-deltas.test.ts`
  验证同步渲染后没有第二次渲染。
- 移除条件：所选 Pi 基线提供相同的同步渲染合并行为。

## L043: 临时布局收缩后恢复聊天行

- 来源：公开 PR
  #331、#333（`ffbfff6`、`76262af`）。补全、历史搜索和整屏交互关闭后，释放出的视口行应显示聊天记录。
- 最小差异：组件为上一渲染帧提供布局标记。只有所有根组件的标记保持一致且无浮层时，`tui-main-screen.ts`
  才沿用 L040 的可见内容收缩补空行策略；临时布局改变时按 L036 重建必要的聊天投影。渲染状态保存标记，重置时清除。
- 验证：`tui-app.test.ts` 与 `tui-engine-local-deltas.test.ts`
  覆盖主题、设置、历史搜索、图片预览、补全和多行草稿，保留后台活动收缩时的原生滚动行为。真实终端及模型服务仍需另行验收。
- 移除条件：所选 Pi 基线区分临时 UI 收缩与后台内容收缩，并恢复完整聊天视口。

## L044: 在历史草稿中保留 Plugin mention 身份

- 来源：公开 PR
  #334（`67afb61`）。相同显示名的 Plugin 在历史浏览和恢复草稿后仍需指向原来的安装来源。
- 最小差异：Engine 提供通用历史文本解码入口，并与已有 undo 扩展状态一起保存和恢复草稿；Plugin 身份解析仍在产品 Editor 中。
- 验证：`tui-plugin-mentions.test.ts`
  覆盖历史导航、同名不同来源、草稿恢复、删除与撤销；`verify:tui-engine` 校验差异账本。
- 移除条件：所选 Pi 基线提供等价的历史解码与草稿扩展状态契约。

## L043: 布局变化时保留历史滚动位置

- 来源：公开 PR #350（`0dbdc0b`），tag `v0.5.4`。
- 产品契约：全屏聊天脱离尾部跟随后，视口扩大或内容缩短仍保持脱离状态。
- 最小差异：`ScrollView.updateLayout` 只裁剪滚动位置，显式滚动和跟随请求继续决定跟随状态。
- 验证：`tui-scrollbar-interaction.test.ts`
  覆盖滚轮脱离、视口扩大、内容缩短、内容暂时全部可见、后续输出与 End 恢复跟随；`tui-engine-local-deltas.test.ts`
  覆盖权限面板关闭后的表格恢复。
- 移除条件：所选 Pi 基线提供相同的布局裁剪与跟随状态契约。

## L045: 慢终端输出与输入循环隔离

- 来源：公开 PR #379（`ec4a611`）；内部 L044 已用于 Plugin mention 身份，保留该记录。
- 最小差异：POSIX TTY 输出通过有序、分块的异步 `fs.write`
  队列发送，处理部分写入与失败；背压期间合并后续帧，停止前保留最后一帧。
- 产品契约：慢终端不阻塞输入和取消；退出、暂停及外部编辑器交接前排空输出，键盘控制序列仍保持顺序。
- 验证：`tui-terminal-output.test.ts`
  覆盖部分写入、控制顺序、失败、帧合并与编辑器竞态；`tui-app.test.ts` 覆盖退出和暂停。
- 边界：Windows 和非 TTY 保留原写入路径；真实远程 SSH 与 Windows 验收单独进行。
- 移除条件：上游提供等价的有序异步终端输出和背压感知调度。

## L046: 报告流式 Markdown 已提交行数

- 来源：公开 PR #416（`e51bd44`），公开台账编号 L045；内部 L045 已用于慢终端输出隔离，保留该记录。
- 产品契约：常规模式下流式回复只把追加文本无法再改变的行写入原生滚动历史；仍在增长的表格、列表等块不会改写历史。
- 最小差异：`components/markdown.ts` 暴露
  `getStableLineCount()`，返回最近一次渲染中由 L026 流式缓存已提交块产生的前导行数；渲染输出不变。
- 验证：`tui-app.test.ts`
  常规模式原生历史用例覆盖表格变宽、列表变松散、长文本运行中进入历史及运行结束后的历史精确一致。
- 移除条件：所选 Pi 基线提供等价的流式 Markdown 已提交前缀契约。

## L047: 丢弃已进入原生历史的定稿行

- 来源：公开 PR #416（`e51bd44`），公开台账编号 L046；内部同步补充完整 native-history
  replay 的 reset 传播。
- 产品契约：常规模式长会话帧耗时有界，且不改写原生滚动历史；真正清空 native
  scrollback 后必须重放完整保留投影。
- 最小差异：`Component.takeDiscardedRows()`
  让根组件报告自上一帧起丢弃的前导行数；这些行全部位于上一视口之上时，`tui-main-screen.ts`
  从保留行中去掉它们并平移视口与光标行号后再做差分。其他情况沿用原有差分与重建路径；行数报错时由原有历史比对触发重建，不会残留旧行。完整 replay 真的发送
  `\x1b[3J` 清空 native scrollback 前，沿 `TuiSurfaceHost`、`TuiChatLayout` 通知 `TranscriptView`
  清除 retained-history 裁剪锚点，并在清空后重新 render 完整保留投影；viewport-only resize
  preview 不触发该 reset。
- 产品边界：MCode Transcript 只丢弃远在屏幕之上的完整定稿单元，剩余输出是上一帧输出的精确后缀。普通
  `invalidate()` 不清除裁剪锚点；但 resize
  settle、强制重建、文档收缩等完整 replay 会先重置锚点，避免已进入 native
  history 的前缀在重放后消失。
- 验证：`tui-engine-local-deltas.test.ts` 覆盖首次/批量定稿不提前裁剪、裁剪后 settled resize
  replay 恢复最早前缀、`renderNow(true)` full
  replay 恢复完整历史、裁剪后的增量 rebase，以及报少/报多丢弃行数时历史仍精确无残留；本轮三份受影响 focused 文件共 190
  tests
  passed，`pnpm --filter @minimax/code typecheck`、`pnpm --filter @minimax/code verify:tui-engine`
  和受影响文件 ESLint（0 errors）通过，`git diff --check` 通过。
- 移除条件：所选 Pi 基线支持丢弃已提交的文档前缀，并提供等价的 native-history full replay
  reset/re-render 契约。

## L048: 输出驱动的重建期间保持已上滚的读者位置

- 来源：公开 PR
  #429（`56221c1`）与 #434（`a5b56b7`），公开台账编号 L047；内部 L047 已用于丢弃已进入原生历史的定稿行。
- 产品契约：读者在原生滚动历史中上滚时，没有用户输入的、需要重建的文档变化不能把视口带回滚动历史顶部：临时布局收缩（回复结束时任务列表收起）、已进入原生历史的文本被改变或删除、文档收缩越过上一视口，或高于小屏幕的 footer 刷新。跟随尾部的读者仍停在底部；输入驱动的重建保留 L036 的完整视口与历史唯一性（#426）。
- 原因：L036 用 ED 3 清理后重放文档。xterm.js 等宿主在滚动历史重建期间保持已上滚状态，ED
  3 会把视口移到第 0 行，重放无法再把它移回；没有输出序列能恢复宿主的滚动偏移。
- 最小差异：`tui.ts` 在输入块包含按键或粘贴时调用受保护的
  `onUserInput()`；输入块按控制序列拆分，焦点、窗口、光标位置、设备属性/状态、kitty
  flag、模式回报，OSC/DCS/APC 字符串、SGR 鼠标回报和按键释放不计入，因此与回报同块的按键仍计入。`tui-main-screen.ts`
  中未知或变化布局的收缩只有在用户输入后一秒内才立即重建，覆盖输入驱动的关闭；否则沿用 L040 的补空行并标记延迟重放。该窗口外的其他 L036 重建同样先原地重绘并标记延迟重放：历史文本改变时从上一视口起点重绘，使同帧增长仍进入原生历史；补空行无法吸收的收缩（历史改变、浮层、图片或上一视口已无剩余行）绘制文档最后几行。延迟后的用户输入、稳定后的 resize 重放或
  `stop()` 才执行该 L036 重建，并同样经过 L047 的 native-history
  reset。resize 保留既有延迟重放。`PI_DEBUG_REDRAW=1`
  日志行带进程 id、是否推迟重建，以及字母数字已遮蔽的首个变化历史行。
- 产品侧：Transcript 不再在后续定稿输出出现后删除一次性反馈（运行时长提示、已结束的临时 `!`
  shell 块、过期的运行错误），这原本是历史文本改变的主要来源；上面的兜底覆盖其余原因，例如屏幕太小放不下欢迎面板时欢迎头部的实时状态。
- 取舍：输出驱动的布局收缩后，到下一次按键前历史与屏幕之间可能留有空行；其他输出驱动的重建后，到下一次按键前原生历史可能保留过期、已删除或重复的行，屏幕本身是最新的。一秒输入窗口是启发式：在该窗口内上滚且恰好遇到布局收缩的读者仍可能被移动；输入时不回到底部的宿主仍可能被延迟重放移到顶部。编码为
  `CSI 1;n R`
  的旧式 Shift+F3 类按键无法与光标位置回报区分，不触发重放。读者已上滚时稳定的 resize 仍会把视口移到顶部。
- 验证：`tui-engine-local-deltas.test.ts`
  在 xterm 上滚且无输入时改变一行滚动历史、从真实追加式 Transcript 删除上一轮运行时长、收缩超过一屏、在五行屏幕上刷新更高的 footer，断言无 ED
  3、滚动位置不变且屏幕为最新，下一次按键后历史精确一致；既有重建用例在断言精确历史前先发送按键。另覆盖无输入收起 Tasks 区域、跟随尾部的读者、近期输入立即重建、resize 保留重放、各类回报与仅回报混合块不触发、按键/Escape/与回报混合的粘贴会触发，以及 stop 前执行延迟重放。真实 Windows
  Terminal 与 ConPTY 仍需单独验收。
- 移除条件：所选 Pi 基线在历史重建期间保留宿主滚动位置，或 MCode 不再在用户输入之外重建原生历史。

## L049: 常规模式帧内关闭终端自动折行

- 来源：MiniMax Code/Web 反馈交流群 2026-10-24 反馈：VS
  Code 集成终端里输入 ZWJ 组合 emoji（如 👨‍❤️‍💋‍👨）后，每打一个字，输入框就在下一行重画一遍，旧行不被覆盖。
- 产品契约：常规模式差分渲染按逻辑行做相对光标移动，每个渲染行必须只占一个物理行。终端对某个字素簇的实际绘制宽度和
  `visibleWidth()` 不一致时，也不能让后续帧错位。
- 原因：`visibleWidth()` 把 RGI ZWJ 序列按一个 2 列字素簇计算；xterm.js（VS
  Code 集成终端）不合并 ZWJ 序列，按各个码点分别绘制，实际宽 6～7 列。Editor 会把每行补齐到满宽，多出的列在自动折行开启时被折到下一物理行，此后每一帧都比上一帧低一行。
- 最小差异：`tui-main-screen.ts` 的完整渲染、删除行渲染和差分渲染三条帧输出路径，在 `CSI ?2026h`
  之后发送 `CSI ?7l`，并在 `CSI ?2026l` 之前发送 `CSI ?7h`，与 Pi
  fullscreen 渲染器已有的 DECAWM 用法一致。宽度算法、Editor 布局和 padding 均不改。
- 取舍：只在帧内关闭折行，帧与帧之间、退出后以及外部进程接管终端时，终端都处于默认的折行开启状态。宽度测量偏小时，超出部分在最右列截断，而不是折行（通常只是补齐用的空格）；输入接近右边缘时，最多会有几列文字暂时不可见，直到 Editor 按自己的宽度换行。不支持 DECAWM 的终端忽略该序列，行为与改动前相同。
- 验证：`tui-engine-local-deltas.test.ts` 在 40 列 xterm 上用真实 Editor 逐字输入含 ZWJ
  emoji 的文本，断言输入行只出现一次、上下边框保持原位，且帧以 `CSI ?7h CSI ?2026l`
  结束；该用例在未修复时失败。`tui-pi-0844-sync.test.ts` 的精确帧字节断言同步更新。
- 移除条件：所选 Pi 基线的常规模式渲染器自行防止软折行，或终端宽度测量能与宿主实际绘制宽度保持一致。

## L050: 事件循环阻塞时先读完已排队的 stdin 再超时

- 来源：2026-10-26 用户录屏反馈：MCode 运行任务时在 Warp 切换标签页并移动鼠标，输入框持续出现
  `…24M;35;200M…` 之类的 SGR 鼠标回报残片。
- 产品契约：终端回报（尤其是 fullscreen 下的 SGR 鼠标回报）无论 TUI 是否正忙，都不能变成输入框文字，也不能被拆成一次 Escape 按键（运行中 Escape 会停止当前任务）。
- 原因：Node 在同一轮事件循环里先执行到期计时器，再读取 stdin。渲染阻塞事件循环超过序列超时（50ms，单独 ESC 为 10ms）时，若一条回报被 pty 读取拆成两段且后半段已在内核排队，超时回调会先把前半段当作完整输入发出，随后读到的后半段逐字符进入编辑器。fullscreen 开启全量鼠标移动上报（`?1003h`）后，鼠标移动会持续产生回报，切换标签页触发的重绘更容易撞上这个窗口。
- 最小差异：`stdin-buffer.ts` 把序列超时拆成 `timeout - 1`
  与 1ms 两段，第二段在第一段回调内创建，因此 Node 只会在下一轮事件循环执行它，中间先读取已排队的 stdin；`process()`
  收到后续数据时照常取消这个计时器。超时总时长、序列解析、粘贴处理和对外 API 不变；只 fake
  `setTimeout` 的测试同样适用。
- 取舍：只处理事件循环阻塞导致的误判。终端自身隔了超过超时时长才发出后半段的情况仍按原规则处理，不增加按内容猜测的吞字规则。
- 验证：`tui-stdin-buffer-blocked-loop.test.ts`
  用真实 socket 在事件循环阻塞期间排队回报后半段，断言输出为完整的鼠标序列，且单独 ESC 不会被拆出；改动前两个用例稳定失败。同文件还确认真正迟到的输入仍得到 Escape 加文字。Pi 上游
  `stdin-buffer.test.ts` 与 `terminal.test.ts`
  保持不变并通过。另在真实 pty 中阻塞子进程事件循环，复现并确认修复了中段拆分、ESC 单独到达和连续移动回报三种场景。真实 Warp 未验收。
- 移除条件：所选 Pi 基线的超时处理会先读取已排队输入，或 MCode 不再在输入期间同步阻塞事件循环。

## L051: 窄终端单字素折行、深层嵌套 LaTeX 与超大 bracketed paste 边界保护

- 来源：GitHub Issue `#613`。
- 产品契约：交互式 TUI 在 1 列极窄终端输入宽字符/emoji（或 2 列宽遇到 Tab）、渲染超深嵌套 `{` /
  `\begin{...}` / 命令参数的 LaTeX 数学块，以及收到未闭合或超过 1 MiB 的 bracketed
  paste（`ESC [200~`）流时，均不能因无界递归、超宽行重绘抛错、无界缓冲或分块尾块泄漏导致客户端崩溃、误提交或输入卡死。
- 原因：`wordWrapLine` 对所有 `gWidth > maxWidth` 的分段直接自我递归且 `Editor.render`
  在极窄列宽下未钳制宽字素/末尾光标宽度；`LatexParser` 对 `{...}`、命令参数递归与 `renderNested`
  未限制嵌套深度；`StdinBuffer`、`Input` 与 `Editor` 在等待 `ESC [201~` 期间无上限累加
  `pasteBuffer`。
- 最小差异：`components/editor.ts` 仅当 `graphemeSegmenter.segment(grapheme)`
  拆出多于 1 个字素（例如粘贴标记）时才递归折行，在 `Editor.render`
  输出层将超宽不可拆字素与光标组合钳制到终端列宽（保留底层草稿与 `CURSOR_MARKER`），并暴露
  `pasteText` 供已通过输入边界的长文本附件回填直接走内部粘贴路径；`latex.ts`
  在花括号分组、`parseRequiredArgumentValue` 命令参数递归及 `renderNested` 上统一施加
  `MAX_LATEX_PARSE_DEPTH = 64`，超限时标记 `supported = false` 并返回 `undefined`
  回退原文；`stdin-buffer.ts` 提供共享的 `BracketedPasteAccumulator` 供
  `StdinBuffer`、`components/input.ts` 与 `components/editor.ts`
  复用，排除尾部未完整标记前缀后对正文施加 `1_048_576` UTF-16 字符（1
  MiB）上限，并为所有未闭合粘贴配置独立的两阶段
  `pasteTimeout`（默认 5000ms）：空闲超时后释放缓冲内存进入有界重同步排空态，使迟到的含回车粘贴尾块继续被安全吞掉直至
  `ESC [201~`，同时允许新的 `ESC [200~`、`Ctrl+C` 或超时后的 `Escape` 立即恢复普通输入。
- 取舍：超过 1
  MiB 的单次终端粘贴或缺失结束标记的残缺粘贴会被安全排空丢弃而不进入输入框或泄漏回车提交，恰好达 1
  MiB（含展开 Tab 后的附件失败回填）与后续键盘输入保持可用；超过 64 层嵌套的极端 LaTeX 回退原始文本。
- 验证：Engine 本地差异、阻塞循环与草稿单测覆盖 1 列宽普通模式差分重绘宽字符、2 列 Tab、深层花括号/命令参数/嵌套环境 LaTeX、1
  MiB 含 Tab 粘贴附件回填，以及 `StdinBuffer`/`Input`/`Editor` 的超限分块延迟、超过 `pasteTimeout`
  的迟到回车尾块、短帧未闭合恢复与两阶段超时竞态。
- 移除条件：所选 Pi 基线内置等价的窄宽渲染保护、LaTeX 深度限制与有界粘贴排空状态机。

## L052: GFM 裸 URL 自动链接在中文顿号与全角标点处截断

- 来源：GitHub Issue `#649`。
- 产品契约：回复正文中以中文顿号（`、`）、全角逗号（`，`）、中文句号（`。`）或全角括号分隔的多个裸 URL（如
  `https://a.dev、https://b.dev`），每个 URL 必须独立渲染为可点击的 OSC
  8 超链接，分隔符保持普通文本，同时含全角字母数字、半角片假名或叠字符（`々`）的合法裸 URL 不被误截断。
- 原因：`marked` 的 GFM `inline.url` 规则以 `[^\s<]*` 贪婪匹配并在 `_backpedal`
  中只回退 ASCII 标点，不认识 CJK 与全角标点分隔符，导致整串 URL 与中间的顿号被合并成单条损坏的
  `href`。
- 最小差异：在 `components/markdown.ts` 已有的 `StrictStrikethroughTokenizer` 中覆写
  `url(src)`，将输入在首个 CJK 空格/标点或全角/半角 CJK 标点处截断后再交给
  `super.url(...)`（排除全角字母数字、半角片假名及 `々` 等非标点字符）；显式 `[label](url)`
  Markdown 链接语法走 `link()` 分支，不受影响。
- 取舍：裸 URL 中若确实包含未编码的全角标点分隔符，需写成显式 Markdown 链接或百分号编码（符合 RFC
  3986 URI 规范）。
- 验证：Markdown 渲染单测断言顿号、全角逗号/括号/句号分隔的多条裸 URL 各自生成独立的 OSC
  8 链接，含全角字母数字、半角片假名及 `々` 的裸 URL 保持完整，且显式 `[label](url)` 保持原样。
- 移除条件：所选 Pi 基线或 `marked` 上游在 GFM 裸 URL 自动链接中原生排除 CJK 与全角标点分隔符。
