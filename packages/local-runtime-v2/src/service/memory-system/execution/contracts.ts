type MemoryExecutionStage = 'migration' | 'capture' | 'consolidation';
export interface MemoryExecutionTaskInput {
  readonly stage: MemoryExecutionStage;
  readonly operation: 'migrate' | 'capture' | 'rebuild';
  readonly sourceRef: string;
  readonly sourceRevision?: string;
}
interface MemoryExecutionCursor {
  readonly startedAtMs: number;
  readonly taskId: string;
}
export interface MemoryExecutionListInput {
  readonly stage?: MemoryExecutionStage;
  readonly sourceRef?: string;
  readonly startedAfterMs?: number;
  readonly limit?: number;
  readonly before?: MemoryExecutionCursor;
}
interface MemoryExecutionTask {
  readonly taskId: string;
  readonly stage: string;
  readonly operation: string;
  readonly sourceRef: string | null;
  readonly sourceRevision: string | null;
  /** 历史预览迁移的暂存标识；静默迁移不再产生，旧记录保留原值。 */
  readonly previewId: string | null;
  readonly startedAtMs: number;
  readonly finishedAtMs: number | null;
  readonly status: string;
  readonly reason: string | null;
}
export interface MemoryExecutionCall {
  readonly callId: string;
  readonly taskId: string;
  readonly ordinal: number;
  readonly sourceRef: string | null;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly startedAtMs: number;
  readonly finishedAtMs: number | null;
  readonly stopReason: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly totalTokens: number | null;
}
export interface MemoryExecutionUsage {
  readonly requestCount: number;
  readonly finishedCount: number;
  readonly missingUsageCount: number;
  readonly incomplete: boolean;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly totalTokens: number | null;
}
interface MemoryExecutionSummary extends MemoryExecutionTask {
  readonly missingCompletion: boolean;
  readonly usage: MemoryExecutionUsage;
}
export interface MemoryExecutionQuery {
  listTasks(input?: MemoryExecutionListInput): {
    readonly tasks: readonly MemoryExecutionSummary[];
    readonly nextCursor?: MemoryExecutionCursor;
  };
  getTask(taskId: string):
    | (MemoryExecutionSummary & {
        readonly calls: readonly (MemoryExecutionCall & { readonly missingUsage: boolean })[];
      })
    | null;
}

/** 领域装配注入的执行记录能力。 */
export interface MemoryExecutionRecorder {
  readonly query: MemoryExecutionQuery;
  run<T extends { readonly status: string; readonly reason?: string }>(
    input: MemoryExecutionTaskInput,
    action: () => Promise<T>,
  ): Promise<T>;
  withSource<T>(sourceRef: string, action: () => Promise<T>): Promise<T>;
}
