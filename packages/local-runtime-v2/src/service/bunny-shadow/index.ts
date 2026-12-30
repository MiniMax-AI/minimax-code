export { BunnyShadowError } from './contracts.js';
export {
  BunnyShadowService,
  validateAnswerRequest,
  validateCreateRequest,
  validateSaveRequest,
  validateSayRequest,
} from './service.js';
export { composeBunnyShadow } from './initialize.js';
export {
  preForkConclusions,
  preForkOpenTaskReader,
  preForkSendRecorder,
  preForkTaskReader,
  shadowReminderClock,
  shadowShownTime,
} from './pre-fork-tasks.js';
export type { PreForkSendRecord } from './pre-fork-tasks.js';
// Which user messages are the user's own words; the first step locates its next message with it.
export { messageText, opensRound } from './fork-points.js';
export type { ShadowMessageReader } from './contracts.js';
// The gate lives in infra; delivery and composition read it through this barrel.
export {
  createBunnyShadowGate,
  isBunnyShadowEnabled,
} from '../../infra/config/bunny-shadow-gate.js';
