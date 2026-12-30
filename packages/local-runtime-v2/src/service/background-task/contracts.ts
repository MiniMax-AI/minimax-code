import type {
  BackgroundTask,
  BackgroundTaskStatus,
  TaskOutputStore,
  TaskStore,
} from '@mavis/background-task/local';

export interface LocalBackgroundTaskServiceOptions {
  store: TaskStore;
  onChanged?: (task: BackgroundTask) => void;
  outputStore: TaskOutputStore;
  nowMs?: () => number;
  stopRuntime?: (task: BackgroundTask, reason?: string) => Promise<void>;
  /**
   * Suppresses automatic completion wake delivery for a task being stopped directly,
   * before its child runtime aborts and races with terminal persistence.
   */
  suppressDelivery?: (taskId: string, ownerSessionId: string) => void;
  /**
   * 任务提交终态后从统一生命周期出口触发一次，唤醒等待 required_background 的 Goal。
   * 通知会在内存中持续补偿，但进程退出仍会丢失通知；终态活性必须依赖已提交状态，
   * 不能依赖面向用户的通知是否送达。
   */
  onTerminal?: (input: {
    readonly taskId: string;
    readonly ownerSessionId: string;
    readonly status: BackgroundTaskStatus;
  }) => void;
  /**
   * Awaited once a row is durably created, before `create` returns, so a hook
   * runs before the writer submits or delivers the work the row stands for.
   * A rejection is logged and never fails creation.
   */
  onCreated?: (task: BackgroundTask) => Promise<void>;
}
