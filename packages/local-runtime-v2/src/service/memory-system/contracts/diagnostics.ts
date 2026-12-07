/** 调试观察能力；完整载荷只写入显式开启的本地日志。 */
export interface MemoryDiagnosticRecorder {
  run<T>(operation: string, request: unknown, work: () => Promise<T>, newRun?: boolean): Promise<T>;
  event(event: string, payload: unknown): string | undefined;
  flush(): Promise<void>;
}
