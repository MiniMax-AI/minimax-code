# 项目级 MCP 配置

本地 Runtime 按当前 session 的主工作目录读取
`.mcp.json`，Desktop、MCode 交互式 TUI、`mcode exec`、`mcode acp`
和使用同一 Runtime 的 CLI 共用这一能力。出于安全隔离，仓库声明的项目级 MCP server **默认处于
`pending_approval`（未批准）状态**，必须经用户在本机显式批准配置摘要后才会展开环境变量并建立连接。

```json
{
  "mcpServers": {
    "repo-tools": {
      "command": "node",
      "args": ["./tools/mcp-server.js"],
      "env": { "API_TOKEN": "${REPO_API_TOKEN}" }
    },
    "docs": {
      "type": "http",
      "url": "${DOCS_MCP_URL:-https://example.com/mcp}",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }
    }
  }
}
```

## 默认未批准与配置摘要授权（Fail-Closed）

- Runtime 从 session 的 canonical `workspaceDir`（`realpath`）只读解析
  `.mcp.json`，不会改写仓库文件，也不会将授权状态写入项目目录。
- 本机批准记录持久化在 `<dataDir>/mcp/project-approvals.json`（权限 `0600`），按
  `(realWorkspaceRoot, serverName) -> approvedEntryDigest` 绑定。
- `approvedEntryDigest`
  基于**环境变量展开前**的归一化原始条目模板计算（`type`、`command`、`args`、`env` 原始模板、`url`
  原始模板、`headers` 原始模板、`oauth`）。一旦 `.mcp.json` 被修改（例如 `git pull`
  改动命令、参数、URL、请求头或新增 `${SECRET}`
  引用），摘要即自动失配：在下一次检查、工具发现或调用重读配置时中止在途调用并关闭旧连接，条目自动退回
  `pending_approval`。
- 未获批的条目在 `listNativeToolsForTurn`、`listToolsLive`、`call`
  及 OAuth 发现中一律不建连（Fail-closed）：
  - **交互式 TUI `/mcp`**：在 **Project · .mcp.json** 分组展示
    `pending_approval`、目标命令或远端 origin 以及引用的宿主环境变量名列表（`env: ...`）；选中后按
    `Enter` 或 `A` 打开确认页批准，按 `X` 撤销本机批准。
  - **CLI `mcode mcp`**：支持 `mcode mcp list --project [dir]`
    查看状态、`mcode mcp approve <name> --project [dir]`
    审阅目标与环境变量引用后批准（非交互脚本需显式传 `--yes`），以及
    `mcode mcp revoke <name> --project [dir]`（别名 `deny`）撤销批准。
  - **无交互模式（`mcode exec`、`mcode acp`）**：若当前 profile 的
    `<dataDir>/mcp/project-approvals.json` 未预先批准对应
    `(realWorkspaceRoot, serverName, entryDigest)`，默认跳过连接。
  - **Desktop（含本机与 SSH 远程项目会话）**：
    - **会话内待批准感知与一键批准**：打开包含未批准 `.mcp.json`
      条目的项目会话时，输入框上方会展示待批准提示条（`ProjectMcpApprovalNotice`）；点击「查看并批准」弹出确认框（`ProjectMcpApprovalHost`），展示配置文件路径、传输方式、目标命令/地址、引用的宿主环境变量名以及同名全局配置覆盖提示，确认后通过所属 Runtime（本机或对应 SSH 开发机）的
      `ApproveProjectMcpServer` 写入该机器
      `<dataDir>/mcp/project-approvals.json`。若关闭提示条，忽略状态按 `entryDigest`
      记录，`.mcp.json`
      内容变更后自动重新提醒；批准不带静态认证头的远程 MCP 后会自动衔接 OAuth 检查与浏览器授权。
    - **设置页查看与撤销批准**：在「设置 →
      MCP」（以及插件管理页 MCP 标签）顶部新增「项目 MCP（.mcp.json）」分区（`ProjectMcpSection`），支持在当前 Runtime 来源下切换项目目录查看各条目的
      `pending_approval` / `configured` / `available` / `disabled` / `error`
      状态，并直接执行**批准**或**撤销批准**（`RevokeProjectMcpServer`）。
- 可以在 `.mcp.json` 中设置 `enabled: false`
  停用条目。删除文件或整份文件无效时，移除项目层并恢复同名 profile 配置。

## 环境变量展开与 `stdio` 宿主环境隔离

- **静态解析与变量展开解耦**：只读解析、`inspectProjectMcp` 以及处于 `pending_approval` / `disabled`
  状态时，Runtime **不读取、不展开
  `process.env`**，仅静态提取并记录条目引用的环境变量名列表（`referencedEnvVars`）供审批预览披露。
- **禁止动态 `command`**：`stdio` 条目的 `command` 可执行文件路径禁止使用 `${VAR}`
  动态插值，必须为静态字面量。
- **`args`、`env`、`url`、`headers` 模板**：支持 `${VAR}` 与
  `${VAR:-default}`，仅在该条目已获本机批准后才对照宿主环境展开；变量缺失时停用该 server 并仅提示变量名，绝不回显变量值。
- **拦截内部运行时变量**：禁止引用 MCode / Runtime 自身内部边界与凭据变量（如
  `MAVIS_*`、`__MAVIS_*`、`MINIMAX_DATA_DIR`、`AGENTARCHON_*`、`MCODE_*`
  凭据变量等），静态解析阶段即直接报错阻断。
- **项目级 `stdio` 最小环境变量白名单（`envPolicy: 'minimal'`）**：用户 `~/.minimax/mcp.json` 与内置
  `matrix` 保持默认继承策略，而项目级 `.mcp.json` 的 `stdio` 子进程强制启用 `minimal`
  白名单，仅从宿主环境放行运行必需的基础系统变量：
  - 基础系统与终端：`PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`LANG`、`LC_*`、`TERM`、`TMPDIR` /
    `TEMP` / `TMP`、`XDG_*`
  - Windows 系统基础变量：`SystemRoot`、`COMSPEC`、`PATHEXT`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`
  - 证书与代理：`SSL_CERT_*`、`NODE_EXTRA_CA_CERTS`、`HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`
    其余所有业务凭据或自定义变量都必须在 `.mcp.json` 的 `env`
    中显式声明，并在审批预览中经用户确认后才会注入子进程。

## 项目边界、远程 SSRF 防护与同名规则

- 只读取主工作目录的 `.mcp.json`，不向上搜索、不扫描 `/add-dir`。文件最大 1
  MiB，必须为项目内普通文件（允许指向项目内文件的 symlink）。坏 JSON、读失败或名字归一化冲突使整份文件失效；单个 server 的错误不会阻止其他已批准的有效 server。
- 支持 `stdio`、`http`、`streamable-http`、`sse`；不支持的 transport 显示 `error`。支持正整数
  `timeout`（毫秒）；Runtime 内部字段（`builtin`、`tools`、`metadata` 等）不会从项目文件加载。
- `stdio` 子进程 `cwd` 与 MCP `roots/list` 均使用 canonical 主项目目录。
- **远程 HTTP / SSE 私网与重定向防护**：
  - 未批准的非 OAuth `http` / `streamable-http` / `sse`
    项目 server 同样由第 1 层审批门禁统一拦截，不会在首轮自动发包。
  - 已批准的远程项目 server 在每次请求及每一跳 `301/302/303/307/308`
    重定向前均执行 DNS 与目标地址校验：禁止访问或重定向跳入私网（RFC 1918 / CGNAT /
    ULA）、链路本地及云元数据地址（如
    `169.254.169.254`）或回环地址，且跨 origin 重定向自动剥离配置的认证头。
  - 若 `.mcp.json` 配置本身就是用户显式批准的本地开发回环地址（如
    `http://localhost:<port>`、`http://127.0.0.1:<port>`、`http://[::1]:<port>`），仅放行该已批准的固定本地
    `origin`（含同 origin 路径重定向），仍严格拦截向其他本机端口、其他主机或任意私网/元数据地址的跨 origin 重定向。
- **同名覆盖规则**：按 **ACP session > project > profile**
  整条替换，不跨来源拼接 URL、command、env 或 headers。处于 `pending_approval`、`disabled` 或
  `error` 的 project entry 仍遮蔽同名 profile
  entry，防止悄悄回退连接另一个目标；保留的 builtin 名称（如 `matrix`）不能被项目配置覆盖。

## 带认证的远程 MCP 操作示例

在主项目目录创建 `.mcp.json`，将服务商提供的完整 MCP endpoint 写入 `url`：

```json
{
  "mcpServers": {
    "research": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${RESEARCH_MCP_API_KEY}" }
    }
  }
}
```

`${RESEARCH_MCP_API_KEY}`
保持为字面环境变量引用，不把密钥写进文件或 URL。先在启动 MCode 的 shell 中导出该环境变量：

1. 启动 MCode 后输入 `/mcp`，确认 **Project · .mcp.json** 分组下的 `research` 状态为
   `pending_approval`，并核对展示的目标 origin（`https://mcp.example.com`）与引用环境变量（`env: RESEARCH_MCP_API_KEY`）。
2. 选中 `research` 按 `Enter`（或 `A`），在确认页按 `Y` 批准（也可在终端运行
   `mcode mcp approve research --project`）。批准后状态变为 `configured`；若缺少环境变量则显示
   `error` 并阻止连接。
3. 关闭面板后发起工具调用请求，连接成功后状态变为 `available`。
4. 若后续 `.mcp.json` 内容发生变更，条目会自动退回 `pending_approval`，需重新审阅并批准；也可随时在
   `/mcp` 按 `X` 或运行 `mcode mcp revoke research --project` 撤销批准。

## OAuth 授权

已获本机批准且未配置静态 `Authorization` 头的远程项目 server 可以走标准 MCP OAuth（RFC
9728 发现，PKCE S256）：

- 项目文件里的 `oauth` 只允许
  `callbackPort`（1024–65535）；`clientId`、`scopes`、`callbackHost`、`authServerMetadataUrl`、`clientSecret`
  等字段会报配置错误，`oauth` 与 `headers.Authorization` 互斥。
- 未批准（`pending_approval`）的项目 server 不会暴露或触发 OAuth 发现；需先完成项目 server 批准，再通过 TUI
  `/mcp` 或 `mcode mcp login <name> --project` 完成 OAuth 浏览器授权。
- OAuth 凭据按 `project:<工作区 realpath>` 隔离，授权前仍需确认来源、MCP
  origin、issuer 与 client_id，且授权服务器端点禁止解析到私网、回环或链路本地地址。
- 撤销项目批准（`/mcp` 按 `X` 或 `mcode mcp revoke <name> --project`）或 `.mcp.json`
  条目变更导致摘要失配时，同进程已启动的 OAuth 授权尝试会立即取消并释放本地回调监听；跨进程撤销或配置变更也会在回调兑换令牌与凭据落盘前重验本机批准摘要，拒绝继续发包换取或保存凭据。
