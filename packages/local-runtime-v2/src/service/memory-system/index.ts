/**
 * Memory V2 对外导出面。
 *
 * 只暴露 runtime 装配需要的入口与类型；领域服务、adapter 与契约细节都不外泄，
 * 消费方一律经 `InitializedMemorySystem` 的九个成员访问（§5.17）。
 */
export {
  initializeRuntimeMemoryV2System,
  initializeProductionMemoryV2System,
  type RuntimeMemorySystem,
} from './production.js';
// §5.15 DesktopAdapter 需要的作用域展示标识；全局单作用域下即 scopeKey 本身。
export { GLOBAL_SCOPE_KEY } from './contracts.js';
// 宿主写记忆模型的参数，兼容层与组合根共用。
export type { MemoryModelChoice } from './contracts/rollout-contracts.js';

export { createMemoryExecutionQuery } from './execution/query.js';
// Shared mechanics only; Bunny owns independent files, policy, sources and cursors.
export { MemoryExecutionLedger } from './execution/ledger.js';
export { MemoryScopeMutationCoordinator } from './policies/scope-mutation.js';
export { redactMemorySecrets } from './secret-redactor.js';
export { MemoryV2ModelGateway } from './adapters/model-gateway.js';
export {
  createConsolidationWorkdirTools,
  type MemoryAgentToolDefinition,
} from './adapters/consolidation-workdir-tools.js';
export {
  MemorySubscriptionQuota,
  type MemorySubscriptionQuotaOptions,
} from './model-call/memory-quota.js';
export { resolveMemoryV2Config } from './config.js';
export { DesktopMemoryService } from './desktop/desktop-memory-service.js';
export type { LocalMemoryFacade } from './files/local-memory-facade.js';
export type { LocalDataCollector } from './files/local-data-collector.js';
export { handleMemoryBusEvent } from './files/local-memory-orchestration.js';
export { createLocalMemorySubsystem } from './host-memory.js';
export type { LocalSystemReminderService } from './host-memory.js';
export { recordMemorySessionTerminal } from './files/local-memory-orchestration.js';
export { v1AutoMemoryWritesStopped } from './files/local-memory-orchestration.js';
export { executeLocalMemoryTool } from './files/local-memory-tool.js';

export * from './policies/cli-sunset-notice.js';
export { createGlobalMemoryModelCompletion } from './model-call/completion.js';
export {
  computeMemoryModelConfigFingerprint,
  extractProviderKeyFromModelName,
  isUnrecoverableMemoryModelConfigError,
  MemoryModelConfigCircuitBreaker,
  type MemoryModelConfigFingerprintInput,
} from './model-call/model-config-guard.js';
export type { MemoryContextCompactorFactory, MemoryModelKind } from './model-call/contracts.js';
export type { MemoryModelCallObserver } from './model-call/observed-call.js';
