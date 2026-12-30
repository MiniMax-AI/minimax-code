// 任务表的持久化枚举。内置执行方沿用 v22 的默认值，与会话的 agentName 无关。
export const taskExecutor = { builtIn: 'bunny', external: 'external' } as const;
