import type { IRuntimeEvent } from '@mavis/protocol';
import type { RespData } from '@mavis/agent-core/protocol/agent-message';

/**
 * Pending event 队列元素。
 *
 * 单独拆出这个接口定义 + parseStreamResp helper 是为了把
 * `output-safety-writer.ts` 主文件行数压到 layout gate 默认 500 行预算内
 * （见 `scripts/check-local-runtime-layout.mjs`）。
 */
export interface PendingEvent {
  /** 原始 runtime event；真正 flush 时会原样写给 inner writer。 */
  event: IRuntimeEvent;
  /** 是否已通过审核/无需审核；只有队首连续 true 才会被释放。 */
  releasable: boolean;
}

/**
 * 解析 `stream_resp` payload 字符串为 `RespData`。解析失败返回 undefined
 * （caller 视为"无 text chunk 可审，但仍按 producer 顺序入队"）。
 */
export function parseStreamResp(event: IRuntimeEvent): RespData | undefined {
  const raw = event.payload?.stream_resp;
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    return JSON.parse(raw) as RespData;
  } catch {
    return undefined;
  }
}
