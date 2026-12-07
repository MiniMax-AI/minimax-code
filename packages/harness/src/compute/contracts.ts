/**
 * Compute 抽象：harness core 只看接口和 capabilities，不感知 compute 的具体形态。
 *
 * 设计 §5.4 的接口族逐字照抄；`ByteRange` / `ExecOptions` / `ExecResult` 设计正文只引用
 * 未定义，在本文件补齐（见各自注释）。按需下发（PendingIngress）只有云端需要，由
 * cloud-harness-server 的 run compute 闸门实现，不在 harness 契约内。
 *
 * 各形态的实现：
 *   local-machine（桌面 in-process）：fs = physical-fs；process = srt-macos 沙箱；transfer = 本机 HTTP 下载 / 上传
 *   cloud-sandbox：三组能力都走 SC 接口，链路 harness → AS /harness/compute/* → SC → pyworker → ComputePod
 *     fs       = SandboxControlFileSystem（SC 文件 RPC：StatFile / ReadFile / WriteFile / ListDir / ...）
 *     process  = SandboxControlProcess（exec = ExecShell；spawnBackground = ShellJob）
 *     transfer = SandboxControlTransfer（SC DownloadFiles / UploadFiles）
 *     envd 是 SC 的内部实现，不出现在任何接口中
 *   桌面 remote：fs / process / transfer = Compute Bridge 客户端（反向 WSS）
 */

/** 字面量联合，对齐 sandbox-backend-seam ADR。 */
export type ComputeKind = 'cloud-sandbox' | 'local-machine' | 'none';

export interface ComputeEnvironment {
  readonly kind: ComputeKind;
  /** 云端 = session 的 envOwner（不是 sandbox_id，ComputePod 由 AS 每次调用时解析）；本地 = 'local'。 */
  readonly id: string;
  /** 只能收窄，不能扩大。 */
  readonly capabilities: ComputeCapabilities;
  /** 不再写死 /workspace。 */
  readonly workspace: WorkspaceLayout;
  /** kind = 'none' 时缺省。 */
  readonly fs?: ComputeFileSystem;
  readonly process?: ComputeProcess;
  /** compute 与对象存储之间的大文件搬运（预签名 URL）。 */
  readonly transfer?: ComputeTransfer;
  /** 每次工具调用结束的清理（ADR 两级清理之一）。 */
  onInvocationEnd(): Promise<void>;
}

export interface WorkspaceLayout {
  /** agent 可见工作区：云端通常为 /workspace，桌面为用户项目目录。 */
  readonly root: string;
  /** harness 写入的 agent 可见状态，例如 <root>/.mavis。 */
  readonly stateDir: string;
  readonly home?: string;
}

export interface ComputeCapabilities {
  readonly fileSystem: boolean;
  readonly shell: boolean;
  /** cloud-sandbox 为 true（SC ShellJob）。 */
  readonly backgroundProcess: boolean;
  /** cloud-sandbox 为 false：exec 结束时一次性回调 onData；后台进程按 offset 读输出。 */
  readonly streamingOutput: boolean;
  /** 支持预签名 URL 搬运；为 false 时 harness 退回 fs.writeFile 分块写入。 */
  readonly transfer: boolean;
  readonly network: 'unrestricted' | 'policy' | 'none';
  /** computer use / 浏览器，仅 local-machine 可能为 true。 */
  readonly gui: boolean;
  readonly separatesOutputStreams: boolean;
}

export interface FileStat {
  readonly path: string;
  readonly type: 'file' | 'dir' | 'symlink';
  readonly size: number;
  readonly mtimeMs: number;
  /** 文件才有；edit / write 的乐观并发校验用。 */
  readonly sha256?: string;
}

/**
 * 设计未定义，本文件补齐：从 `offset` 起读 `length` 字节；`length` 缺省读到文件末尾，
 * 单次仍受 8MB 上限约束。
 */
export interface ByteRange {
  readonly offset: number;
  readonly length?: number;
}

export interface ReadFileChunk {
  readonly content: Uint8Array;
  /** 读到了文件末尾；compute 未返回 eof 时按已到末尾处理。 */
  readonly eof: boolean;
  /** 底层读取一并返回的目标文件 stat（跟随符号链接后）；不支持的宿主可省略。 */
  readonly stat?: FileStat;
}

export interface ComputeFileSystem {
  stat(path: string, opts?: { sha256?: boolean }): Promise<FileStat | null>;
  /** 单次上限 8MB，大文件按 range 分段。 */
  readFile(path: string, opts?: { range?: ByteRange }): Promise<Uint8Array>;
  /**
   * 可选复合读取：一次往返同时拿到区间字节、eof 与目标文件 stat（cloud-sandbox HarnessReadFile 原生支持）。
   * 未实现时调用方退回 stat + readFile。
   */
  readFileChunk?(path: string, opts?: { range?: ByteRange }): Promise<ReadFileChunk>;
  writeFile(
    path: string,
    data: Uint8Array,
    opts?: { mkdirp?: boolean; ifMatchSha256?: string; mode?: number },
  ): Promise<FileStat>;
  readdir(
    path: string,
    opts?: { recursive?: boolean; maxEntries?: number; exclude?: readonly string[] },
  ): Promise<ReadDirResult>;
  mkdir(path: string, opts?: { recursive?: boolean }): Promise<void>;
  rename(from: string, to: string, opts?: { overwrite?: boolean }): Promise<void>;
  realpath(path: string): Promise<string>;
  remove(path: string, opts?: { recursive?: boolean }): Promise<void>;
  /** 批量 sha256 + md5，一次往返。 */
  digest(paths: readonly string[]): Promise<readonly FileDigest[]>;
}

export interface ReadDirResult {
  readonly entries: readonly FileStat[];
  readonly truncated: boolean;
}

export interface FileDigest {
  readonly path: string;
  readonly size?: number;
  readonly sha256?: string;
  readonly md5?: string;
  readonly error?: string;
}

/**
 * 设计未定义，本文件补齐。设计注释为「cwd / env / timeout / signal / onData」。
 * 不支持 stdin；`streamingOutput = false` 时 onData 在命令结束后一次性回调。
 */
export interface ExecOptions {
  /** 缺省为 `workspace.root`。 */
  readonly cwd?: string;
  /** 只注入这里列出的变量；不继承 harness 进程的环境。 */
  readonly env?: Readonly<Record<string, string>>;
  /** 命令超时；缺省由 compute 决定（cloud-sandbox 为 60s）。 */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onData?: (chunk: Uint8Array, stream: 'stdout' | 'stderr') => void;
}

/** 设计未定义，本文件补齐：后台命令另带发起它的 turn 与 tool call（云端记到 background task 上）。 */
export interface BackgroundSpawnOptions extends ExecOptions {
  readonly turnId?: string;
  readonly toolCallId?: string;
  /**
   * 谁要的后台进程（对齐桌面 metadata.executionMode）：bash `run_in_background` 为
   * explicit_background，托管前台为 managed_foreground。
   */
  readonly executionMode?: 'explicit_background' | 'managed_foreground';
  /** 模型给出的 bash description（不同于命令时才有）；云端用作 background task 的显示名。 */
  readonly description?: string;
}

/** 设计未定义，本文件补齐；字段对齐 SC ExecResult。 */
export interface ExecResult {
  /** 超时或被信号终止时为 null。 */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** 输出超过 compute 上限（cloud-sandbox 为 8MB）被截断。 */
  readonly outputTruncated: boolean;
  readonly durationMs: number;
}

export interface ComputeProcess {
  /** cwd / env / timeout / signal / onData。 */
  exec(command: string, opts: ExecOptions): Promise<ExecResult>;
  /** 仅 backgroundProcess = true 时提供。 */
  spawnBackground?(command: string, opts: BackgroundSpawnOptions): Promise<BackgroundProcessHandle>;
}

export type BackgroundPromoteOptions =
  | { readonly mode: 'auto_promoted'; readonly startedAtMs: number }
  | {
      readonly mode: 'managed_foreground';
      readonly startedAtMs: number;
      readonly settledStatus: 'succeeded' | 'failed';
      readonly delivered: true;
    };

export interface BackgroundProcessHandle {
  /** 交给模型的后台任务 id，可直接用于 task_output / task_stop；云端临时前台句柄晋升前为 fg.<sessionId>.<nonce>。 */
  readonly id: string;
  status(): Promise<{ state: 'running' | 'exited' | 'killed' | 'timeout'; exitCode?: number }>;
  readOutput(
    offset: number,
    limitBytes?: number,
  ): Promise<{ chunk: string; nextOffset: number; truncated: boolean }>;
  stop(reason?: string): Promise<void>;
  /** 将尚未写入后台任务表的临时前台句柄延迟落库晋升为正式后台任务，返回正式 task_id。 */
  promote?(promoteOpts: BackgroundPromoteOptions): Promise<string>;
}

/** compute 与对象存储之间的大文件搬运。harness 只签发 URL（单对象、短 TTL），字节不经过 harness / AS / SC。 */
export interface ComputeTransfer {
  /** compute 按预签名 GET 下载，校验 sha256 / size 后原子落盘（同目录临时文件 + rename）。 */
  download(
    items: readonly DownloadItem[],
    opts?: DownloadOptions,
  ): Promise<readonly TransferResult[]>;
  /** compute 按预签名 PUT 上传；URL 签入 Content-MD5 时，文件在 digest 之后被改动会被 OSS 拒绝。 */
  upload(items: readonly UploadItem[], opts?: TransferOptions): Promise<readonly TransferResult[]>;
}

export interface DownloadItem {
  readonly url: string;
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly mode?: number;
}

export interface UploadItem {
  readonly path: string;
  readonly url: string;
  readonly contentMd5?: string;
  readonly contentType?: string;
}

export interface TransferOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
}

export interface DownloadOptions extends TransferOptions {
  /** 必须与目标在同一文件系统。 */
  readonly stagingDir?: string;
  /** 全部下载并校验通过后才开始替换（端云协同落盘用）。 */
  readonly allOrNothing?: boolean;
}

export interface TransferResult {
  readonly path: string;
  readonly ok: boolean;
  readonly sha256?: string;
  readonly size?: number;
  readonly error?: 'checksum_mismatch' | 'http_error' | 'timeout' | 'path_rejected';
}
