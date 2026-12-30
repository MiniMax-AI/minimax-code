import type { RespData } from '@mavis/agent-core/protocol/agent-message';

export function parseRespData(raw: string): RespData | undefined {
  try {
    const parsed = JSON.parse(raw) as RespData;
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}
