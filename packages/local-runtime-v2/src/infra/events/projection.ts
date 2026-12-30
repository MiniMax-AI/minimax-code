import {
  RuntimeEventType,
  type IRuntimeEvent,
  type IRuntimeStopReason,
  type RuntimeEventStatus,
} from '@mavis/protocol';

interface LocalRuntimeStreamRespFrame {
  kind: 'stream.resp';
  eventId: string;
  sessionId: string;
  turnId?: string;
  runtimeSeq?: number;
  /**
   * Browser-facing payload body. This is the same flat RespData JSON string
   * archon-server writes as `data: <RespData JSON>` after unwrapping cloud
   * RuntimeEvent envelopes.
   */
  data: string;
}

interface LocalRuntimeSessionStatusFrame {
  kind: 'session.status';
  eventId: string;
  sessionId: string;
  turnId?: string;
  status?: RuntimeEventStatus;
  stopReason?: IRuntimeStopReason;
  event: IRuntimeEvent;
}

interface LocalRuntimeTurnTerminalFrame {
  kind: 'turn.terminal';
  eventId: string;
  sessionId: string;
  turnId?: string;
  runtimeSeq?: number;
  status?: RuntimeEventStatus;
  stopReason?: IRuntimeStopReason;
  event: IRuntimeEvent;
}

interface LocalRuntimeGenericFrame {
  kind: 'runtime.event';
  eventId: string;
  sessionId: string;
  turnId?: string;
  runtimeSeq?: number;
  event: IRuntimeEvent;
}

export type LocalRuntimeProjectionFrame =
  | LocalRuntimeStreamRespFrame
  | LocalRuntimeSessionStatusFrame
  | LocalRuntimeTurnTerminalFrame
  | LocalRuntimeGenericFrame;

function eventIdentity(event: IRuntimeEvent) {
  return {
    eventId: event.event_id,
    sessionId: event.session_id,
    ...(event.turn_id ? { turnId: event.turn_id } : {}),
  };
}

function eventSequence(event: IRuntimeEvent) {
  return typeof event.runtime_seq === 'number' ? { runtimeSeq: event.runtime_seq } : {};
}

function eventStatus(event: IRuntimeEvent) {
  return {
    ...(event.payload?.status !== undefined ? { status: event.payload.status } : {}),
    ...(event.payload?.stop_reason !== undefined ? { stopReason: event.payload.stop_reason } : {}),
  };
}

export function projectLocalRuntimeEvent(event: IRuntimeEvent): LocalRuntimeProjectionFrame | null {
  if (event.type === RuntimeEventType.STREAM_RESP) {
    const streamResp = event.payload?.stream_resp;
    if (typeof streamResp !== 'string' || streamResp.length === 0) return null;
    return {
      kind: 'stream.resp',
      ...eventIdentity(event),
      ...eventSequence(event),
      data: streamResp,
    };
  }

  if (event.type === RuntimeEventType.SESSION_STATUS) {
    return {
      kind: 'session.status',
      ...eventIdentity(event),
      ...eventStatus(event),
      event,
    };
  }

  if (event.type === RuntimeEventType.TURN_TERMINAL) {
    return {
      kind: 'turn.terminal',
      ...eventIdentity(event),
      ...eventSequence(event),
      ...eventStatus(event),
      event,
    };
  }

  return {
    kind: 'runtime.event',
    ...eventIdentity(event),
    ...eventSequence(event),
    event,
  };
}
