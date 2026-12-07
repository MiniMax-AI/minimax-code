# @minimax-ai/code-acp

MiniMax Code 的零依赖 ACP 启动器，供 ACP Registry 与外部客户端通过 `npx` 启动：

```sh
npx -y @minimax-ai/code-acp@<version> acp
```

`@minimax-ai/code` 同时提供 `mcode` 和 `mcode-tools` 两个 bin，`npx`
无法自动选择入口；同时主包体积较大并带有原生依赖。因此本包保持**零运行时依赖**（仅提供一个
`code-acp` 入口），按以下顺序解析并启动 `mcode`：

1. **隔离缓存优先**：若 `~/.minimax-code/acp-releases/@minimax-ai__code@<version>`
   已就绪，直接通过当前 `node` 启动；
2. **同前缀依赖与本机安装复用**：检查同级
   `node_modules/@minimax-ai/code`、官方安装器目录（`~/.minimax-code/current`）及 `PATH`
   / 常见系统目录中版本兼容（`>= <version>`）的 `mcode`，命中时零下载直接复用；
3. **冷机即时握手 + 隔离源后台自引导**：当本机尚未安装兼容版本的 `mcode` 时，`code-acp acp`
   会在 stdio 上立即代答 ACP `initialize` 请求（避免客户端因首次拉包超过 120s 报
   `pending: initialize` 超时），同时清理继承的 `npm_config_*` 环境变量、使用仅白名单保留 `~/.npmrc`
   代理项（`proxy`/`https-proxy`/`noproxy`）的隔离 `userconfig` 从公网
   `https://registry.npmjs.org/`（可通过 `MCODE_ACP_NPM_REGISTRY` 覆盖）将
   `@minimax-ai/code@<version>` 原子安装到 `~/.minimax-code/acp-releases/`（可通过
   `MCODE_ACP_CACHE_DIR` 覆盖；默认优先 `--prefer-offline` 复用本机缓存，若刚发版导致旧元数据报
   `ETARGET`/`notarget` 则自动以 `--prefer-online` 重试一次），完成后向真实 `mcode acp`
   重放握手上下文并透明桥接后续会话请求。

本包不加入 pnpm workspace。每个正式版 `mcode-tui-v<version>` tag 的流水线里，GitLab 的
`mcode-acp:prod:publish` 在 `mcode-npm:prod:release` 成功后自动发布，沿用
`NPM_PUBLIC_AUTH_TOKEN`，不需要额外变量。版本从 tag 取得，发布前校验公网同版本 `@minimax-ai/code`
已可读且产物保持零依赖单 bin 契约。

漏发的版本不需要重发主包。可以在受保护分支（如 `preview_train`）上手动 Run pipeline，设置
`MCODE_ACP_BACKFILL_VERSION=<version>`，由 `mcode-acp:prod:backfill` 用 CI
token 补发；也可以用个人账号从仓库根目录执行。根目录 `.npmrc`
指向内部镜像，登录时必须显式指定公网 registry，否则凭证会写到内部镜像；账号开启 2FA 时在发布命令前加
`npm_config_otp=<code>`：

```sh
npm login --registry https://registry.npmjs.org/
node scripts/publish-code-acp.mjs <version>
```

发布完成后，ACP registry 的 package 为 `@minimax-ai/code-acp@<version>`，args 保持 `["acp"]`。
