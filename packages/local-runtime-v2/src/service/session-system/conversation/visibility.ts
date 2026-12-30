import type { LocalSessionRecord } from '../../../infra/conversation/session-record.js';

export function isVisibleTreeSession(session: LocalSessionRecord): boolean {
  if (session.visibility === 'hidden') return false;
  const purpose = session.purpose ?? '';
  return !purpose.startsWith('peek_') && !purpose.startsWith('peek:');
}
