import type { LocalSessionRecord } from '../../../infra/conversation/session-record.js';
import { isLocalChildWorkerSession } from '../../session-system/index.js';

export function shouldEnableLocalTaskTool(session: LocalSessionRecord): boolean {
  return !isLocalChildWorkerSession(session);
}
