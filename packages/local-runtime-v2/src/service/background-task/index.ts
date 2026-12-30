export { initializeBackgroundTaskService } from './initialize.js';
export { attributeTaskRowRound } from './state/round-attribution.js';
export {
  MAX_ACTIVATED_DELIVERY_RETRIES,
  backgroundTaskDeliveryRetrySuffix,
  backgroundTaskNotificationReceiptAlias,
  backgroundTaskNotificationReceiptAliases,
  DELIVERY_DEFERRED_MARK,
  DELIVERY_REQUESTED_MARK,
  isDeliveryDeferred,
  isTrackedActiveBackgroundTask,
  shouldScheduleLostTaskDelivery,
  persistStoppedTaskDelivery,
} from './state/delivery-deferral.js';
export {
  buildLocalBashAdapter,
  HEAVY_COMMAND_ADMISSION_WAIT_SYMBOL,
  stopBackgroundLocalBashTask,
  type HeavyCommandSignalWaitMetadata,
} from './execution/bash-runner.js';
export { createChildBashLifecycle } from './execution/child-bash-lifecycle.js';
export { createTaskSubagentWait } from './execution/task-subagent-wait.js';
export {
  buildBackgroundTaskDeliveryPrompt,
  parseBackgroundTaskDeliveryPromptTasks,
  type BackgroundTaskDeliveryPromptEntry,
} from './execution/delivery-prompt.js';
export {
  admitBackgroundTask,
  abortAdmittedBackgroundTask,
  getActiveBackgroundTaskCount,
  closeBackgroundTaskAdmission,
  beginBackgroundTaskShutdown,
  drainBackgroundTasks,
} from './control/lifecycle.js';
export {
  openUserStopWindow,
  isTaskDeliverySuppressed,
  isUserStopWindowOpen,
  userStopAdmissionHold,
  runSerializedUserStop,
} from './control/user-stop-suppression.js';
export type { UserStopWindowHandle } from './control/user-stop-suppression.js';
export { stopSessionBackgroundWork } from './control/session-cascade.js';
export type { StoppedTaskRecord } from './control/session-cascade.js';
export {
  isCascadeDisabledByPolicy,
  logUserStopPolicy,
  readUserStopPolicy,
} from './control/user-stop-policy.js';
export type { CascadeKindPolicy } from './control/user-stop-policy.js';
export { resolveUserStopScope } from './control/user-stop-scope.js';
export type { UserStopScope } from './control/user-stop-scope.js';
