# 状态栏配置指南

mcode TUI 的底部状态栏支持通过 `/statusline`
面板或配置文件自定义**展示哪些项**以及**排列顺序**，风格对齐 codex 的
`tui.status_line`。只有一份构建、一份 item 目录；`[V]` 机读状态协议由配置里的 `build-mode`
项 opt-in，与构建方式无关，任何构建都能通过配置开启或关闭。普通展示项按列表顺序渲染；一旦配置
`build-mode`，状态栏就专用于机器契约，其他展示项不会同栏输出。

## TL;DR

输入 `/statusline` 打开普通状态栏配置面板：

- `↑` / `↓` 选择条目，`Space` 勾选，`←` / `→` 调整顺序。
- 输入文字搜索 ID 或条目说明；搜索期间不能重排，清空搜索后恢复。
- `Ctrl+R` 恢复默认选择；`Enter` 保存并立即应用，`Esc` / `Ctrl+C` 取消草稿。
- 预览使用当前状态栏的真实数据和同一套窄屏收缩逻辑；没有数据的条目会提示暂不可用，不虚构额度或使用量。
- 全部取消后保存会写入 `[]` 并隐藏状态栏；恢复默认后保存会移除
  `tui.statusLine`，保留默认的条件显示策略。
- 保存期间等待写入完成；写入失败保留原文件和当前状态栏，面板保留草稿供重试。
- 普通与全屏模式都会按可用终端高度收缩面板；小窗口优先保留搜索、当前选项和保存/取消提示。
- 有待处理的权限 / 问题交互时不能打开，侧会话中也不可用；普通运行中可打开，不发起模型请求。

面板只管理普通展示项。自动化需要在当前 profile 的 `config.yaml`（默认
`~/.minimax/config.yaml`）配置：

```yaml
tui:
  statusLine:
    - build-mode
```

保存后重启 mcode，状态栏就会输出一条给自动化读取的 `[V]` 契约行。 `build-mode`
不在普通选择器中；已经启用时，面板只解释如何修改配置并重启，不会切换机读协议或结果通道。

## 配置落点

- 文件：`~/.minimax/config.yaml`（即运行时数据目录下的 `config.yaml`）。
- 键：`tui.statusLine`，值是一个**字符串数组**，每个元素是一个 item id。
- 顺序即渲染顺序（从左到右）。
- 列表里出现的项才渲染；没列的项不显示。

### 行为约定

| 情况                              | 结果                                                     |
| --------------------------------- | -------------------------------------------------------- |
| **没写 `tui.statusLine`**（缺省） | 回退到普通默认状态栏，**不含** `build-mode`（见下）      |
| **写了空数组 `[]`**               | 状态栏为空，**不**回退默认                               |
| **写了无法识别的 id**             | 静默忽略该项，其余正常渲染（兼容手改 / 旧配置 / 新版本） |
| **重复的 id**                     | 只保留第一次出现，后续去重                               |
| **列表含 `build-mode`**           | `[V]` 契约独占状态栏；其余 item 即使同时配置也不会渲染   |
| **config 缺失 / 损坏 / 读不出**   | 静默回退默认，绝不阻塞 TUI 启动                          |

> 配置只校验「是不是数组」，具体 item id 的合法性交给 TUI 判断——所以写错一个 id 不会让整栏崩掉。

## 已发布 item 清单

| item id                | 展示内容                                                                      |
| ---------------------- | ----------------------------------------------------------------------------- |
| `build-mode`           | 机读 agent 状态契约（`[V]`），独占状态栏，默认不开，需显式列出                |
| `current-dir`          | 当前工作目录                                                                  |
| `session-title`        | 会话标题                                                                      |
| `git-branch`           | 当前 git 分支                                                                 |
| `review-link`          | 当前分支关联的 GitHub PR / GitLab MR                                          |
| `plan-mode`            | Plan Mode 状态                                                                |
| `approval-mode`        | 权限 / 审批模式                                                               |
| `model-with-reasoning` | 模型名 + reasoning 档位（身份）                                               |
| `model`                | 仅模型名（`model-with-reasoning` 的精简版）                                   |
| `subagent`             | 子 agent 指示                                                                 |
| `token-quota`          | token 额度 / 计划                                                             |
| `cache-read-ratio`     | 当前 Session 的整体缓存读取率（如 `Cache 80%`）                               |
| `context-window`       | 当前上下文总容量，如 `Context 1M` / `Context 512K`，默认开启；尚无容量时隐藏  |
| `context-remaining`    | 剩余上下文百分比，使用与 `/context` 相同的 Runtime snapshot，数据不可用时隐藏 |
| `context-meter`        | 剩余上下文刻度条，默认关闭；与 `context-remaining` 使用同一用量快照           |
| `custom-command`       | 自定义命令 stdout；默认内联首行，可选独立多行区域，默认不开                   |

`cache-read-ratio` 聚合当前 Session 已落库的 usage，口径为
`cacheRead / (input + cacheRead + cacheWrite)`；其中 `input`
是未命中缓存的新输入。该指标直接聚合 provider usage 中现有的缓存字段；provider 未提供缓存计数时会按
`0` 参与，因此混合 provider Session 可能低估缓存读取率。尚无 prompt
token 时该项不显示。usage 落库后 Runtime 会通过进程内通知刷新当前 Session，读取失败时保持静默。`/usage`
会同时展开 Read、Fresh、Write 三项 token 数。

### 别名（写这些也认，会归一到规范 id）

| 你写的                                                    | 归一到                 |
| --------------------------------------------------------- | ---------------------- |
| `status-protocol` / `vela`                                | `build-mode`           |
| `workspace` / `cwd` / `project-dir`                       | `current-dir`          |
| `git` / `branch`                                          | `git-branch`           |
| `pr` / `mr` / `pull-request` / `merge-request` / `review` | `review-link`          |
| `permissions` / `permission-mode`                         | `approval-mode`        |
| `model-with-thinking` / `identity`                        | `model-with-reasoning` |
| `sub-agent`                                               | `subagent`             |
| `quota` / `token-plan`                                    | `token-quota`          |
| `cache-read`                                              | `cache-read-ratio`     |
| `context` / `context-left`                                | `context-remaining`    |
| `custom`                                                  | `custom-command`       |

`context-meter` 可通过 `/statusline` 选中，也支持 `context-bar` / `context-gauge` 别名。与
`context-remaining`
同时配置时，只在刻度条的配置位置展示一份剩余量。空间不足时从 8 格缩为 6 格，再缩为
`Ctx N%`；用量未知时隐藏。`build-mode` 仍独占整行，默认配置保持不变。

## 默认项（不配置时）

不写 `tui.statusLine` 时，状态栏按以下顺序渲染：

```
current-dir · session-title · git-branch · review-link · plan-mode · approval-mode · model-with-reasoning · context-window · subagent · token-quota · context-remaining
```

`build-mode`（`[V]` 机读标记）**不在默认项里**，必须在 `tui.statusLine`
里显式列出才会渲染——这也是开启机读协议的唯一入口，与用哪种构建无关。写在列表任意位置都行；它会接管整条状态栏，避免将自由文本与严格机器行混在一起。想关掉就把它从列表里去掉。默认状态栏在尚无有效用量时显示
`context-window`；一旦 Runtime 提供有效用量，就由 `context-remaining`
替换容量并持续显示剩余百分比，两者不会同时出现。会话切换清空旧数据，刷新失败不沿用旧值。上下文来自最近一次 Runtime 快照，不是逐 token 实时计数。显式配置不应用这项互斥规则，仍严格按所选条目渲染。`cache-read-ratio`
仍可显式配置，但不再占用默认状态栏。窄屏优先保留权限、上下文预警、模型与会话标题；上下文最短形式仍保留
`Ctx`，与套餐的 `5h` / `W` 配额区分。

`context-window`
显示已知总容量，不依赖用量或剩余百分比。默认状态栏在用量可用后会用剩余百分比替换它；显式配置该项时则持续显示容量。欢迎页使用已选默认模型的容量；有会话后优先使用 Runtime 用量快照中的窗口，再使用快照模型窗口；快照尚不可用时隐藏，不回退到其他会话或全局默认。例如
`✦ MiniMax-M3 · Thinking On · Context 1M`；空间不足时缩短为 `Ctx 1M`，仍按状态栏优先级让位。已自定义
`tui.statusLine` 的用户可在 `/statusline` 中勾选 `context-window`，或恢复默认配置。 `context`
别名仍指向 `context-remaining`，不会改变已有配置含义。`build-mode` 独占规则也适用于此项。

`custom-command` 同样**不在默认项里**：它会执行一个用户配置的外部命令，必须显式列出并配置
`tui.customStatusLine.command` 才生效（见下节）。

## 自定义命令扩展（`custom-command`）

`custom-command` 是通用的状态展示扩展：每次触发时执行 `tui.customStatusLine.command`，通过 stdin
JSON 传入当前上下文，再把 stdout 作为展示文本。脚本可以展示 Session、环境、构建、任务或自行查询的费用；TUI 不解释这些业务字段，也不新增计费、用量或 Hook 事件体系。

默认 `display: inline`，只取
**stdout 首行**作为原状态栏里的一个展示项，继续参与窄终端收缩 / 丢弃适配。已有配置无需迁移：

```yaml
tui:
  statusLine:
    - current-dir
    - git-branch
    - custom-command
  customStatusLine:
    command: my-status-probe # 必填；tokenize 规则同 externalEditorCommand
    timeoutMs: 5000 # 可选；默认 5000，限制在 500–30000
    intervalSeconds: 0 # 可选；默认 0（仅事件驱动），>0 时最小 10 秒
```

### 独立多行区域

显式设置 `display: block` 后，自定义输出默认显示在原状态栏上方；设置 `position: below` 可移到下方。
`custom-command` 不再占用原行里的一个段，其余已配置项的顺序、内容和宽度适配不变。 `maxLines`
默认 3，向下取整并限制在 1–5；设置为 1 也仍是独立区域。未知 `display` 回退到内联模式，单独设置
`maxLines` 不开启多行。 `position` 只接受 `above` / `below`，缺省或未知值按 `above`
处理；内联模式忽略此项。

在现有 `tui.statusLine` 列表里追加 `custom-command`，然后配置：

```yaml
tui:
  # 示例保留普通状态项；若已有自己的列表，只追加 custom-command。
  statusLine:
    - current-dir
    - session-title
    - git-branch
    - review-link
    - plan-mode
    - approval-mode
    - model-with-reasoning
    - subagent
    - token-quota
    - context-remaining
    - custom-command
  customStatusLine:
    command: node "/absolute/path/status.mjs"
    display: block
    position: above # 可选；below 放在原状态栏下方
    colorMode: plain # 可选；ansi 允许脚本输出颜色
    maxLines: 2
    timeoutMs: 5000
    intervalSeconds: 15
```

例如 `status.mjs` 读取现有上下文，输出两行：

```js
import { readFileSync } from 'node:fs';

const status = JSON.parse(readFileSync(0, 'utf8'));
console.log(`Session: ${status.session_title ?? status.session_id ?? '未选择'}`);
console.log(`Model: ${status.model ?? '加载中'} | Workspace: ${status.workspace_dir}`);
```

显示结构如下：

```text
Session: 修复构建
Model: MiniMax-M3 | Workspace: /path/to/workspace
原状态栏：目录 | 分支 | 权限 | 模型 | ...
```

改成 `position: below` 后，原状态栏先显示，上述两行自定义内容紧随其后。

多行按 LF / CRLF 分隔，去掉各行首尾空白及空行；超出 `maxLines`
的行丢弃，每行按终端可用宽度截断，不自动折行。普通模式和全屏模式均先为输入、交互和原状态栏留空间，高度不足时减少或隐藏自定义行，窗口变大后恢复缓存内容。脚本输出不写入对话记录。

**`build-mode` 优先于整个扩展**：即使同时配置 `display: block`、`position: below`、
`colorMode: ansi`、`maxLines: 5` 和
`custom-command`，也不会执行命令或增加任何自定义行，仍只输出原来的无 ANSI `[V]` 契约。未配置
`tui.statusLine`、配置空数组或没有列出 `custom-command` 时，单独的命令配置不会生效。

### 脚本颜色

`colorMode` 支持 `plain` / `ansi`。缺省、未知值或 `plain` 保持原来的灰色纯文本； `ansi`
允许脚本在 inline 和 block 两种模式中控制前景色、背景色。颜色来自脚本 stdout，TUI 不定义进度条、配额或业务字段，用户可以自行查 API、读缓存并拼接输出。

例如将 `command` 指向下面的脚本，配置 `display: block`、`position: below`、
`colorMode: ansi`，可在原状态栏下方显示彩色文本进度条（百分比仅为演示值）：

```sh
#!/bin/sh
printf '5小时额度 [\033[32m████████\033[90m░░\033[0m] 79%% 剩余\n'
printf '周额度    [\033[32m█████████\033[90m░\033[0m] 86%% 剩余\n'
```

允许的 ANSI
SGR 使用分号参数：普通 / 高亮 16 色前景与背景（30–37、40–47、90–97、100–107）、256 色（`38;5;n` /
`48;5;n`）、RGB（`38;2;r;g;b` /
`48;2;r;g;b`）和重置（0、39、49）；颜色分量限制在 0–255。混入加粗、闪烁、隐藏等其他属性或无效颜色参数的整条 SGR 会被丢弃。移动光标、清屏、终端标题、超链接、剪贴板和其他控制指令始终被过滤。

多行继承脚本在前一行末保留的颜色，每个渲染行 / 内联段在截断后重置颜色，避免影响分隔符、原状态栏、输入框和填充区域。超宽内容按终端列宽截断，不折行；ANSI 指令不占列宽。终端禁用颜色（如
`NO_COLOR`）时退回纯文本；具体调色板和 RGB 显示效果由终端能力决定。

### 触发时机

命令在以下事件触发（stdin JSON 的 `event` 字段标明原因）：

| event              | 时机                                |
| ------------------ | ----------------------------------- |
| `startup`          | TUI 启动                            |
| `turn-end`         | 一轮对话结束（busy → idle）         |
| `session-change`   | 活动 Session 变化（缓存值先清空）   |
| `workspace-change` | 工作目录变化（缓存值先清空）        |
| `interval`         | 配置了 `intervalSeconds` 的周期刷新 |

命令串行调度；等待当前结果期间的新触发只合并成**一次**尾随重跑（取最新事件），不会排队。超时会结算本次运行、关闭管道并尝试强制终止命令进程树；即使命令忽略终止信号，或子进程一直持有stdout，后续刷新也不会一直等待
`close` 事件。POSIX 使用独立进程组，Windows 使用系统 `taskkill /T /F`，不可用时回退到终止根进程。

### stdin 协议（protocol 1）

命令的 stdin 会收到一行 JSON（字段为 snake_case；上下文缺失的字段直接省略）：

```json
{
  "protocol": 1,
  "event": "turn-end",
  "session_id": "…",
  "workspace_dir": "/path/to/workspace",
  "model": "…",
  "session_title": "…",
  "tui_version": "0.5.0"
}
```

命令可以忽略 stdin 直接输出；退出码 `0`
且未超时才采纳 stdout，成功返回空输出会隐藏自定义展示。这是状态命令的独立输入协议；接入已有脚本时需适配字段，其他工具的 hooks 配置不会自动导入。

### 行为约定

| 情况                              | 结果                                                     |
| --------------------------------- | -------------------------------------------------------- |
| 命令成功（exit 0）                | inline 取首行；block 按配置展示多行；空输出隐藏扩展      |
| 命令失败 / 超时 / 无法启动        | **保留上一次成功值**，不闪烁、不报错                     |
| Session / workspace 变化          | 清掉旧值，丢弃之前启动的命令迟到结果，重跑后再显示       |
| 列表含 `build-mode`               | `[V]` 独占状态栏，**命令完全不会执行**，多行区域也不显示 |
| 未配置 `customStatusLine.command` | `custom-command` 项静默不渲染，不报错                    |
| `command` 引号不配对等解析失败    | 该项禁用，TUI 正常启动                                   |
| stdout 超过 8192 个 UTF-16 单元   | 超出部分丢弃；显示行数和每行宽度另受上限约束             |

### 限制与安全

- 命令按 `externalEditorCommand`
  的规则 tokenize：POSIX 下**不经过 shell**，不支持管道 / 重定向，需要的话包一层脚本；Windows 下通过 shell 启动。路径含空格用引号包住。
- 默认剥离输出颜色；只有 `colorMode: ansi` 放行上述颜色指令，终端控制指令始终被过滤。
- 配置只读自 dataDir 级 `config.yaml`（信任等级同 `externalEditorCommand`），不支持项目级来源。
- inline 渲染宽度上限约 60 列，窄终端下逐级截断到 24 / 12 列；block 使用终端可用内容宽度。

## Composer Tips 展示规则

- Tip 位于空闲 conversation 的 Composer 标题行右侧，不进入状态栏，不增加 footer 行数，也不写入 Session、Runtime 或 transcript。
- 文案来自 TUI 内置的只读 i18n 目录，随 TUI locale 使用 `en` 或 `zh-Hans`；不从网络拉取。
- 每个 30 秒时间桶确定性选择一条；Composer 随已有重绘事件更新，不为 Tips 单独创建定时器。因此终端静止时不会只为切换文案而刷新，下一次正常重绘会直接选中当前时间桶对应的 Tip。
- 左侧 Composer 模式和操作提示保持稳定；右侧优先显示完整 Tip，空间不足时使用短版，再不足则整段隐藏。
- Welcome、运行中、Follow-up、Goal、权限 / 问题交互、附件、非空 Draft 和临时提示都优先于 Tip，此时不展示。
- Tips 默认开启。要关闭它，在 `~/.minimax/config.yaml` 设置：

```yaml
tui:
  showTips: false
```

## `[V]` 标记格式（自动化读屏）

`build-mode` item 渲染的 `[V]` 行是给自动化（如评测系统读屏判断轮次状态）用的稳定协议。格式为：

```
[V] seq=<base36> state=<state> session=<session-id|none> turn=<turn-id|none> request=<ref|none> agents=<active>/<total> background=<count>
```

`waiting=<count>` 是 opt-in 扩展字段，仅当 `MCODE_TUI_STATUS_WAITING_FIELD=1` 时插在 `agents=` 与
`background=` 之间；默认不输出，以兼容线上已部署的旧解析器。

- **键顺序固定，整行无 ANSI**：解析器必须按键读取而非按位置猜测；未知状态或缺字段应 fail closed。
- **`seq`**：当前 session 内、机读语义变化时递增的 base36 序列；用于检测一次新的状态转换，不能当作 Runtime
  turn id。
- **`session` / `turn`**：原始 Runtime id（如 `mvs_41a0f678864f45118a737a176fd94daa`、
  `turn_550e8400-e29b-41d4-a716-446655440000`）或 `none`。消费者可以直接用它们关联 Runtime session /
  turn，无需维护映射；内部空白字符会被折叠为 `_`
  以保证按空格分词的解析不被破坏。TUI 提交消息时先生成本地 turn
  id，它只在 Runtime 发回该轮的第一帧后才作为 `turn` 发布；在此之前
  `state=run turn=none`。Runtime 不一定采用这个本地 id：直接发送被拒为 busy、压缩中或已有排队消息而转入 Queue 时，排队消息由 Runtime 另行分配 turn
  id，`turn` 保持 `none` 直到该 Runtime turn 出现。
- **`request` ref**：6 位小写 base36 opaque token 或
  `none`。它由内部 id 稳定映射，不能反解，也不会泄露完整 Runtime id。
- **`agents`**：当前根 Session 尚未结算的 delegated member 数与总数。`queued`、`running`、`waiting`
  都计入 active；已结束的后台 Agent 在 Runtime 报告其根 Session 通知已结算前也计入 active，按子 Session 去重。计数限制为 0–9999。该字段不改变
  `state` 表达的根 turn canonical outcome；需要最终父 Agent 报告的消费者可以在 turn 终态之后继续等待
  `active=0`。默认 Agent 为 Bunny 时例外，见「委派工作未结算时的终态投影」。
- **`waiting`**：`agents` 里正卡在用户决策上的 delegated member 数（`agents`
  的子集，恒不大于 active）。它与 active 分开报，是因为「在等人」不是「在干活」：一个派出去的任务调了
  `ask_user` 或卡在工具审批时，它的 Turn 已经结束、Session 回到 idle：该请求被投影为待决交互时
  `state` 是 `perm` / `ask`；没有被投影时，Bunny 下成功投影被 `active>0` 保持在
  `run`，其他 Agent 发布 `done`。检测静默卡死的消费者应同时看 `state` 与 `waiting>0`，不要只看
  `state`。计数限制为 0–9999，变化会递增 `seq`。
- **`background`**：当前根 Session 尚未结算的后台任务数（bash / workflow /
  custom，不含 Agent，Agent 只计入 `agents`）：Runtime 任务列表中 `queued`、`running`、`stopping`
  的任务，加上已结束但根 Session 通知尚未结算的任务。仍由前台工具调用持有、尚未自动转入后台的 bash 不计入。根 turn 结算后，在结算之后发起的任务列表查询成功前至少报告
  `1`，避免刚转入后台的命令因列表未刷新被漏报为 `0`；因此每个根 turn 结束后可能短暂出现一次
  `background=1`。计数限制为 0–9999，变化会递增 `seq`，但不改变
  `state`：`state=done ... background=1`
  表示根 turn 已结束、仍有后台任务在运行或其结果尚未交回 Agent。
- **通知结算**：`agents` 与 `background` 共用 Runtime 任务列表中的 `notification`
  事实。任务结束后，Runtime 把每个任务的通知回执与接收它的 turn（新开的唤醒 turn 或被注入的运行中 turn）写入同一份 Turn
  ingress 记录；通知一旦放入 steer（写入该记录）、结果已被 completed turn 通过 `task_output`
  读取，或用户停止了该任务，就算结算，不等接收它的 turn 结束。之后的等待由根 turn 的 `state`
  表达：注入运行中 turn 时根 turn 本来就在 `run`；新开唤醒 turn 时，从回执写入到该唤醒 turn 的
  `session.start`（或 `getActiveRun`
  快照）到达 TUI 之间，本次实时会话内观测到的任务会置位通知交接保活，使 `[V]` 保持 `state=run`
  直至新 turn 接管，消除交接缝隙的 `state=done` 且计数为 `0`
  抖动（冷启动已结清的历史任务不会触发该保活）。若绑定的唤醒 turn 始终未启动且无终态事件，保活最长 60 秒后自动回落终态，并向诊断通道写一行
  `notification handoff expired without Turn start` 以便消费者离线识别保活超时回落。同一 Session
  1 分钟内唤醒超过 3 次时唤醒会被推迟（最长约 60s），期间通知未放入 steer，计数保持。Runtime 读不到通知回执时不报告
  `notification`，TUI 按已结算处理，任务列表本身不因此失败。只有启用 `build-mode`
  的 TUI 才在任务列表中请求子 Agent 任务和 `notification`；普通状态栏的 TUI 只列 bash / workflow /
  custom 任务，不读取通知回执。
- **`state`**：只取 `ready`、`run`、`perm`、`ask`、`plan`、`done`、`fail`、`cancel`、`error`。
  `ready` 只在 SSE 已 live 且结构化快照确认没有 active/retiring/queued
  turn 或待决交互时发布；启动、加载、重连、重试、压缩、停止中和交互提交中统一投影为 `run`。
- **待输入**：`perm` / `ask` / `plan` 是稳定、可操作的等待态，必须同时带 `turn` 和
  `request`；提交后立即回到 `run` 并清除 `request`，不发布瞬时 `_submit` 状态。Ask /
  Plan 问卷使用请求中持久化的所属 turn：发起工具的 turn 已结束、或重新打开 Session 恢复待答问卷时，仍保持
  `ask` / `plan`，不能因没有 active turn 而退回 `run`。同时开启 `MCODE_TUI_RESULT_PATH`
  时，发起问卷的 turn 结束也不代表整个任务完成：TUI 在生成终态前回读当前 Session /
  turn 的待答请求，不把暂时没有最终回复判成 `EMPTY_RESPONSE`，也不为这个等待阶段追加
  `exec.result`。用户回答后的后续 turn 可以再次提问；只有实际完成的后续 turn 才输出最终结果。快速回答以工具结果和该 turn 的问卷记录识别等待阶段，不依赖问卷仍为 pending。此规则覆盖普通 Ask、Plan 进入确认和计划审阅；真正空响应或运行失败仍会报错。
- **委派工作未结算时的终态投影**：仅在默认 Agent 为 Bunny（`MCODE_TUI_DEFAULT_AGENT=bunny`）时生效。Bunny 派完工就向用户汇报并结束自己的 Turn，但工作本身还在被派出的 Session 里。自动化驱动把终态当成「可以收卷」（线上 Vela/Ludus 在
  `state=done` 稳定 180 秒后就收），此时收卷会把还在跑的子任务直接丢掉。因此根 turn 成功、但
  `agents` active>0 时，`state` 保持 `run` 并继续携带该 turn 的
  `turn`，直到派出的 Session 全部结算才发布
  `done`；被唤醒的收尾 Turn 结束后同样如此。根 Session 自己的后台任务只计入
  `background`，不挡终态。该保持有上界（默认 30 分钟，`MCODE_TUI_STATUS_DELEGATED_HOLD_MAX_MS`
  可调），超时后仍发布终态，并写一行 `delegated work never finished`
  诊断，便于把这类运行归类为「子任务未完成」而不是静默 0 分；根 turn 一直没有结算记录时，同一上界到期后发布
  `error turn=none`。`fail` / `cancel`
  不受该规则影响。其他 Agent 保持原契约；`MCODE_TUI_STATUS_DELEGATED_HOLD=0` / `=1`
  可强制关闭或开启该保持。诊断行的去向见
  [分发文档](distribution.md)。开启结果通道后，Runtime 发起的 Bunny 回合（例如子任务报告后的返工或静默唤醒）可以正常结束而没有最终回复。此时 TUI 调用
  `refreshActiveDelegatedAgentCount`
  刷新并读取根 Session 的未完成委派计数，最多等待 2 秒。回调抛错、拒绝或超时会记录诊断，并恢复原来的
  `EMPTY_RESPONSE`
  结算，避免结果通道一直挂起。刷新沿用委派视图的容错行为，不保证每次都取得全新快照。若仍有活跃子 Agent 或未结算的完成通知，就保留该回合的成功状态供上述保持规则使用，不追加这个等待阶段的
  `exec.result`，并记录带 session、turn 和 activeAgents 的延后结果诊断。静默唤醒可以等待此前回合派出的工作，不要求本回合再次派发。实际回复仍照常输出结果。没有未完成委派的空回复、其他 Agent 的空回复，以及失败、取消和阻塞保持原契约。用户直接提交的回合仍经过 coordinator 的
  `requireAnswer`
  检查，不适用此例外。中间等待回合不会由定时器补写结果。保持到上界、关闭保持，或委派结算后没有后续交付回合时，
  `[V]` 可能显示该回合的
  `done`，但没有对应结果记录。消费者必须按 session 和 turn 关联结果，不得把缺少记录视为成功，也不得复用此前回合的结果；应按自身截止时间或缺失结果错误结束。
- **已保存回答确认降级时的终态投影**：`build-mode`
  下成功的 turn 在发布终态前会回读一次根 Session 的持久化历史，确认最终 Assistant 正文已经保存；确认被推迟（根 Session 上还有活跃 turn）、失败或超出 2 秒预算时，本轮判为失败，code 为
  `AUTOMATION_HISTORY_RECONCILIATION_FAILED` 或
  `AUTOMATION_HISTORY_RECONCILIATION_TIMEOUT`。默认 Agent 为 Bunny 时，这只是把已保存视图重新水合——消费者实际收取的回答取自 transcript——所以预算放宽到 30 秒，且确认降级时**不改判该 turn 的结果**：仍按 Runtime 的结论发布终态，同时向 transcript 追加一条错误 cell，并写一行带上述 code 的
  `durable history confirmation degraded` 诊断。`MCODE_TUI_TERMINAL_RECONCILIATION_TIMEOUT_MS`
  可调整预算。重新水合会先清空 transcript 再按已保存消息重建，而重建出的单元带的是消息自身的 turn
  id、且消息同时包含工具调用时会被投影成 preamble，因此刚结束的 turn 在重建视图里常常查不到。为此发布前先从实时 transcript 捕获该 turn 的最终回答作为兜底：重建视图能给出回答时以重建结果为准，只有重建查不到时才用捕获值，并写一行
  `recovered the delivered answer`
  诊断，便于把这类运行与重建视图正常的运行区分开。除上述问卷和 Bunny 委派等待回合外，真正没有最终 Assistant 正文的 turn 仍由
  `ExecResultV1` 判成 `EMPTY_RESPONSE` 并归入 `fail`。
- **终态**：`done`、`fail`、`cancel` 是某一 turn 的 canonical terminal state，必须带非 `none` 的
  `turn`。Runtime 的 `blocked` 归并为 `fail`；`ExecResultV1.status` 仍保留精确的 `blocked`
  结果。唯一例外是 Runtime 发回任何帧之前就失败或被取消的提交（例如打开请求被 Runtime 拒绝）：它没有已知的 Runtime
  turn，终态为 `fail turn=none` 或 `cancel turn=none`；对应的 `ExecResultV1`
  记录带的是 TUI 本地 turn id，不能用 `[V]` 的 `turn`
  关联。Runtime 发起的 turn（Goal 续跑、队列自动发出等）被内容审核停止时，`exec.result` 为
  `failed`， `error.code` 为
  `CONTENT_WITHDRAWN`（回复被撤回）、`CONTENT_REVIEW_UNAVAILABLE`（审核没有可用结果）或
  `CONTENT_REVIEW_AUTH_EXPIRED`（审核鉴权过期），不判成
  `EMPTY_RESPONSE`；transcript 只显示审核提示。
- **致命错误**：`error` 固定使用
  `turn=none request=none`，覆盖登录阻断、无效交互等无法归属当前 turn 的错误；自动化消费者应立即失败，并保持到 Session 重置或进程恢复；例外是登录阻断，在同一 Session 内完成登录后即清除。可恢复的重连、history
  refresh 失败或尚未 canonical settle 的 turn 异常继续显示 `run`。
- **唯一事实源**：`[V]` 由 Automation Status
  Store 仅使用 Runtime/controller 的结构化事实维护，不读取面向人的 Activity
  phase、Assistant 文本或 transcript，也不以 spinner/idle 文案推断完成。
- **只读状态行**：该协议不要求、也不允许通过 pane 正文、弹窗文字或 transcript 猜交互状态。

Agent Team 按 `sessionId` 计数。delegation snapshot 用于全量恢复，Runtime
SSE 触发幂等更新。终态成员从 active 移除但仍计入 total。重复、乱序或缺失事件不会永久影响计数，重连后可用 snapshot 恢复。

示例：

```
[V] seq=c state=run session=mvs_41a0f678864f45118a737a176fd94daa turn=turn_550e8400-e29b-41d4-a716-446655440000 request=none agents=2/3 background=0       ← 本轮运行中
[V] seq=d state=perm session=mvs_41a0f678864f45118a737a176fd94daa turn=turn_550e8400-e29b-41d4-a716-446655440000 request=4d5e6f agents=2/3 background=0   ← 等待权限决策
[V] seq=e state=run session=mvs_41a0f678864f45118a737a176fd94daa turn=turn_550e8400-e29b-41d4-a716-446655440000 request=none agents=2/3 background=0      ← 决策已提交，等待 Runtime 确认
[V] seq=f state=done session=mvs_41a0f678864f45118a737a176fd94daa turn=turn_550e8400-e29b-41d4-a716-446655440000 request=none agents=1/3 background=0     ← 根 turn 已成功，仍有 Agent 或报告未结算
[V] seq=g state=done session=mvs_41a0f678864f45118a737a176fd94daa turn=turn_550e8400-e29b-41d4-a716-446655440000 request=none agents=0/3 background=1     ← 根 turn 已成功，仍有后台任务会唤醒 Agent
[V] seq=h state=fail session=mvs_41a0f678864f45118a737a176fd94daa turn=turn_550e8400-e29b-41d4-a716-446655440000 request=none agents=1/3 background=0     ← 本轮失败或阻塞，精确结果读取 side channel
[V] seq=i state=error session=mvs_41a0f678864f45118a737a176fd94daa turn=none request=none agents=0/3 background=0      ← 不归属 turn 的致命错误
```

默认 Agent 为 Bunny 时，`seq=f` 这一行保持 `state=run`，直到 `agents` active 归零才发布 `done`。

完整状态值（8 位 `seq`、最长状态 `cancel`、`mvs_` + 32 位十六进制的 session id、`turn_` +
UUID 的 turn id、request ref、四位 Agent 计数、四位等待计数和四位后台任务计数）为
**182 列**。评测和自动化 tmux 必须至少提供
**190 列**；低于该宽度 TUI 的通用收缩逻辑可能截断该行，消费者必须拒绝不完整记录而不能猜测状态。Ludus 默认 pane 宽度远大于此要求。

## 生效方式

- `/statusline` 保存成功后直接生效，无需重启。写入只更新当前 profile 的
  `tui.statusLine`，保留其他配置字段；若 `config.yaml`
  是符号链接，会原子更新其真实目标并保留链接。YAML 会重新序列化，不保留注释格式。
- 手动编辑 `config.yaml` 后仍需重启；本期不监听文件外部变化。
- 只有选中 `git-branch` 或 `review-link` 才启动状态栏的 Git
  metadata 轮询（每 10 秒）；workspace 变化或 turn 结束时立即刷新。隐藏后停止轮询并丢弃迟到结果，重新启用时立即查询。
- `review-link` 只显示 Runtime 已经知道、还开着的合并请求：Turn 结束时按当前分支查到的，或 Agent 用
  `glab mr create` / `gh pr create` 刚创建的。状态栏本身不请求 GitHub /
  GitLab，编号按最近一次读到的状态着色：红色表示流水线失败或有冲突，黄色表示有修改请求或未解决的讨论，强调色表示流水线运行中，绿色表示可以合并，其余为灰色。合并请求合入或关闭后，这一项不再显示。
- 预览不会查询 Git 或执行外部命令。`custom-command`
  只展示已有成功输出；保存启用后才执行已配置的命令。禁用后清除缓存、停止后续触发并丢弃迟到结果；已经启动的进程仍按原超时策略收尾。快速重新启用也会等待旧进程结束，保持一次最多一个执行进程。

## 说明

- 本期面板不编辑自定义命令内容，也不增加新的指标口径；仍通过 `tui.customStatusLine` 配置命令。
- 普通状态栏在窄终端下会自动做「收缩 / 丢弃」适配；`[V]`
  机器行要求至少 180 列，低于该值不提供可解析保证。
