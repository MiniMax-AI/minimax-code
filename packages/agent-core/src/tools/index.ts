/**
 * `@mavis/agent-core/tools` —— tool protocol types, `defineRuntimeTool`, and
 * decorated-class `bindTool` / `toRuntimeTool` helpers.
 *
 * Usage:
 *
 * ```ts
 * import { defineRuntimeTool } from '@mavis/agent-core/tools';
 * import { Type } from '@sinclair/typebox';
 *
 * const CloudBashTool = defineRuntimeTool({
 *   name: 'bash',
 *   description: 'Execute a command in the cloud sandbox executor.',
 *   schema: Type.Object({ command: Type.String() }),
 *   async execute(ctx, input, signal) { ... },
 * });
 * ```
 */

export type {
  ProgrammaticToolCompleteness,
  ProgrammaticToolResult,
  ToolDefinition,
  ToolImpl,
  ToolResult,
  ToolResultContent,
  ToolExecutionContext,
  ToolExecutionMode,
  ToolOperationClassifier,
  RuntimeTool,
  RuntimeToolSource,
  ToolCallProvenanceResolutionInput,
  ToolCallProvenanceResolver,
} from './types.js';
export {
  attachProgrammaticErrorData,
  attachProgrammaticErrorRaw,
  type ProgrammaticImageEncoding,
  readImageEncodedContent,
  readProgrammaticErrorData,
  readProgrammaticErrorRaw,
  recordImageEncodedContent,
  withProgrammaticResult,
} from './programmatic.js';
export {
  createPtcToolFactCollector,
  PTC_DEFAULT_FOREGROUND_BASH_TIMEOUT_MS,
  PTC_DEFAULT_WALL_CLOCK_MS,
  PTC_HARD_KILL_SHORT_BASH_TIMEOUT_MS,
  PTC_MAX_WALL_CLOCK_MS,
  readPtcChildExecutionDetails,
  readPtcExecutionDetails,
  readPtcToolCallRecords,
  resolvePtcWallClock,
  type PtcChildCallStatus,
  type PtcChildDeadline,
  type PtcChildTimeoutDecision,
  type PtcChildDisplayResult,
  type PtcChildDisplayResultInput,
  type PtcChildDisplayResultShaper,
  type PtcChildExecutionDetails,
  type PtcExecutionDetails,
  type PtcRetainedFact,
  type PtcTaskOutputReadRecord,
  type PtcToolCallRecord,
  type PtcToolExecutionBatch,
  type PtcToolExecutionError,
  type PtcToolExecutionOutcome,
  type PtcToolExecutionRequest,
  type PtcToolExecutor,
  type PtcToolFactCollector,
  type PtcToolResultProjection,
  type PtcToolResultProjectionInput,
  type PtcToolSource,
  type PtcWallClock,
  type PtcWallClockSource,
} from './ptc.js';
export { defineRuntimeTool, type RuntimeToolDeclaration } from './define.js';
export { isToolSteerInterruption, steerInterruptibleSignal } from './steer-interruption.js';
export { bindTool, toRuntimeTool } from './bind.js';
export { prepareEditArguments, type PreparedEditArguments } from './edit-prepare-arguments.js';
export {
  isRuntimeToolInputValid,
  repairRuntimeToolInput,
  validateRuntimeToolInput,
  type RuntimeToolInputRepair,
  type RuntimeToolInputValidation,
} from './input-validation.js';
export {
  TURN_STOPPING_TOOL_RESULT_DETAIL,
  TURN_TERMINATING_TOOL_RESULT_DETAIL,
  isTurnClosedByTerminatingTools,
  isTurnClosedByTerminatingToolsAt,
  isTurnStoppingToolResultDetails,
  isTurnTerminatingToolResultDetails,
  isWaitingForUserToolResultDetails,
} from './turn-termination.js';
export {
  TOOL_REJECTION_REASONS,
  attachTrustedHostReminders,
  classifyStructuredCommandErrorKind,
  copyTrustedHostReminders,
  markToolErrorKind,
  markToolRejection,
  readToolErrorKind,
  readToolRejectionReason,
  readTrustedHostReminders,
  toolResultIsError,
  type ToolErrorKind,
  type ToolRejectionReason,
} from './result-error.js';
export {
  ReadToolDef,
  WriteToolDef,
  EditToolDef,
  BashToolDef,
  GrepToolDef,
  GlobToolDef,
  TodoWriteToolDef,
  TaskToolDef,
  type ReadToolInput,
  type WriteToolInput,
  type EditToolInput,
  type BashToolInput,
  type GrepToolInput,
  type GlobToolInput,
  type TodoWriteToolInput,
  type TaskToolInput,
} from './builtin-defs.js';
