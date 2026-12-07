/** Internal Agent composition gate. The package `./agent` export points at public.ts. */
export * from './public.js';
// Storage-level config parse failure. Exposed so aggregation consumers outside
// the Agent service (pin hydration, sidebar composition) can isolate one broken
// agent.md without deep-importing storage internals.
export { PRIMARY_AGENT_NAME } from './domain/names.js';
export { AgentConfigError } from './storage/canonical-agent-config.js';
export {
  createRuntimeAgentComposition,
  type AgentCutoverLogEvent,
  type AgentStorageLockScope,
  type AgentRuntimeOwner,
} from './composition.js';
export { LocalPromptSnapshotSource } from './prompt-snapshot-source.js';
export { redactedAgentRef, redactedErrorFacts } from './diagnostics.js';
export { readPromptWithBuiltinFallback } from './prompt-template.js';
export {
  BUNNY_AGENT_RENDERER_ENTRY,
  renderBunnyHelperAgentSections,
  renderBunnyMemorySections,
} from './builtin/bunny-prompt.js';
export type { LegacyIdentityDetachEvent } from './application/_migration-legacy-identity-detach.js';
export type { LegacyCustomAgentMaterializationEvent } from './application/legacy-custom-materialization.js';
export {
  AgentImportService,
  type AgentImportFormat,
  type AgentImportPreview,
} from './application/agent-import.js';

export { emitSubagentTelemetry } from './runtime/subagent-telemetry.js';
export { roleClass } from './runtime/subagent-telemetry.js';
export { SUBAGENT_TELEMETRY_EVENT } from './runtime/subagent-telemetry.js';
export { resolveTaskTarget } from './runtime/port.js';
export type { AgentReferenceResolver } from './runtime/port.js';
export type { SubagentTelemetryHost } from './runtime/subagent-telemetry.js';
export type { LocalTaskTargetFacts } from './runtime/port.js';
export { createSubagentFinishTelemetrySink } from './runtime/subagent-telemetry.js';
export { emitResourceAmbiguityTelemetry } from './runtime/subagent-telemetry.js';
export type { AgentReferenceReadScope } from './runtime/port.js';
export { inferNameResolutionSource } from './runtime/subagent-telemetry.js';
export { telemetryErrorCode } from './runtime/subagent-telemetry.js';
