import type { RuntimeTool, RuntimeToolSource, ToolDefinition } from '@mavis/agent-core/tools';

import { userMessageText } from '../skill-catalog-window/notice.js';
import {
  compactionSummaryKey,
  compactionSummaryTimestamp,
  findLastCompactionSummary,
} from './compaction-summary.js';
import { isNewestNotice } from './window-notice.js';
import {
  adoptToolSearchSessionState,
  forgetToolSearchAnnouncements,
  forgetToolSearchSessionState,
  noteCompaction,
  peekToolSearchSessionState,
  type ToolSearchSessionState,
} from './session-state.js';
import type { McpAutoDeferDecision } from './types.js';
import type {
  FrozenToolSearchEntry,
  ToolSearchDeviation,
  ToolSearchDeviations,
  ToolSearchProvenance,
  ToolSearchWindow,
} from './window.js';

const TOOL_AVAILABILITY_NOTICE_TAG = '<tool-availability-update>';

const RECORD_VERSION = 1 as const;

type Pairs<V> = readonly (readonly [string, V])[];

export interface FrozenToolSearchEntryRecord {
  readonly def: ToolDefinition;
  readonly source: RuntimeToolSource;
  readonly serverName?: string;
  readonly signature: string;
}

export interface ToolSearchWindowRecord {
  readonly fingerprint: string;
  readonly autoDecision?: McpAutoDeferDecision;
  readonly inlineOrder: readonly string[];
  readonly inline: Pairs<FrozenToolSearchEntryRecord>;
  readonly deferred: Pairs<FrozenToolSearchEntryRecord>;
  readonly gateways: boolean;
  readonly disabledSkillNames?: readonly string[];
}

export interface ToolSearchSessionRecord {
  readonly version: typeof RECORD_VERSION;
  readonly window?: ToolSearchWindowRecord;
  readonly windowStartedAtMs?: number;
  readonly told?: Pairs<ToolSearchDeviation>;
  readonly toldText?: string;
  readonly everTold: boolean;
  readonly addedInWindow: Pairs<ToolSearchProvenance>;
  readonly changedInWindow: readonly string[];
  readonly pending?: {
    readonly text: string;
    readonly deviation: Pairs<ToolSearchDeviation>;
    readonly added: Pairs<ToolSearchProvenance>;
    readonly confirmed: boolean;
  };
  readonly latestTurnCarriedNotice?: boolean;
  readonly historyChecked: boolean;
  readonly discovered: readonly string[];
  readonly lastSummaryKey?: string;
  readonly carried: readonly string[];
}

export function exportToolSearchSession(sessionId: string): ToolSearchSessionRecord | undefined {
  const state = peekToolSearchSessionState(sessionId);
  if (!state) return undefined;
  return {
    version: RECORD_VERSION,
    ...(state.window ? { window: serializeWindow(state.window) } : {}),
    ...(state.windowStartedAtMs !== undefined
      ? { windowStartedAtMs: state.windowStartedAtMs }
      : {}),
    ...(state.told !== undefined ? { told: [...state.told.entries()] } : {}),
    ...(state.toldText !== undefined ? { toldText: state.toldText } : {}),
    everTold: state.everTold,
    addedInWindow: [...state.addedInWindow.entries()],
    changedInWindow: [...state.changedInWindow],
    ...(state.pending
      ? {
          pending: {
            text: state.pending.text,
            deviation: [...state.pending.deviation.entries()],
            added: [...state.pending.added.entries()],
            confirmed: state.pending.confirmed,
          },
        }
      : {}),
    ...(state.latestTurnCarriedNotice !== undefined
      ? { latestTurnCarriedNotice: state.latestTurnCarriedNotice }
      : {}),
    historyChecked: state.historyChecked,
    discovered: [...state.discovered],
    ...(state.lastSummaryKey !== undefined ? { lastSummaryKey: state.lastSummaryKey } : {}),
    carried: [...state.carried],
  };
}

export function restoreToolSearchSession(
  sessionId: string,
  raw: unknown,
  history?: readonly unknown[],
): boolean {
  if (raw === undefined) {
    forgetToolSearchSessionState(sessionId);
    return true;
  }
  if (!isObject(raw) || raw.version !== RECORD_VERSION || typeof raw.everTold !== 'boolean') {
    forgetToolSearchSessionState(sessionId);
    return false;
  }
  try {
    const window = raw.window !== undefined ? deserializeWindow(raw.window) : undefined;
    const told = raw.told !== undefined ? deserializeDeviations(raw.told) : undefined;
    const addedInWindow = deserializeProvenanceMap(raw.addedInWindow);
    const changedInWindow = new Set(deserializeStringArray(raw.changedInWindow));
    const discovered = [...deserializeStringArray(raw.discovered)];
    const carried = deserializeStringArray(raw.carried);
    let pending: ToolSearchSessionState['pending'];
    if (raw.pending !== undefined) {
      if (!isObject(raw.pending) || typeof raw.pending.text !== 'string') {
        forgetToolSearchSessionState(sessionId);
        return false;
      }
      pending = {
        text: raw.pending.text,
        deviation: deserializeDeviations(raw.pending.deviation),
        added: deserializeProvenanceMap(raw.pending.added),
        confirmed: raw.pending.confirmed === true,
      };
    }
    const historyHasNotice = Boolean(
      history?.some((msg) => userMessageText(msg)?.includes(TOOL_AVAILABILITY_NOTICE_TAG)),
    );
    const restored: ToolSearchSessionState = {
      ...(window ? { window } : {}),
      ...(typeof raw.windowStartedAtMs === 'number'
        ? { windowStartedAtMs: raw.windowStartedAtMs }
        : {}),
      told,
      ...(typeof raw.toldText === 'string' ? { toldText: raw.toldText } : {}),
      everTold: raw.everTold || historyHasNotice,
      addedInWindow,
      changedInWindow,
      ...(pending ? { pending } : {}),
      ...(typeof raw.latestTurnCarriedNotice === 'boolean'
        ? { latestTurnCarriedNotice: raw.latestTurnCarriedNotice }
        : {}),
      historyChecked: raw.historyChecked === true,
      discovered,
      ...(typeof raw.lastSummaryKey === 'string' ? { lastSummaryKey: raw.lastSummaryKey } : {}),
      carried,
    };
    adoptToolSearchSessionState(sessionId, restored);
    if (history) {
      if (!historyShowsToldToolNotice(restored, history)) {
        forgetToolSearchAnnouncements(sessionId);
      }
      const summaryIndex = findLastCompactionSummary(history as never);
      const summary = summaryIndex >= 0 ? (history[summaryIndex] as never) : undefined;
      if (summary) {
        noteCompaction(
          sessionId,
          compactionSummaryKey(summary),
          compactionSummaryTimestamp(summary),
        );
      }
    }
    return true;
  } catch {
    forgetToolSearchSessionState(sessionId);
    return false;
  }
}

function historyShowsToldToolNotice(
  state: ToolSearchSessionState,
  history: readonly unknown[],
): boolean {
  const hasAnyNotice = history.some((msg) =>
    userMessageText(msg)?.includes(TOOL_AVAILABILITY_NOTICE_TAG),
  );
  if (!hasAnyNotice) return !state.told?.size;
  if (state.toldText === undefined) return false;
  return isNewestNotice(history as never, state.toldText, TOOL_AVAILABILITY_NOTICE_TAG, false);
}

function serializeEntry(entry: FrozenToolSearchEntry): FrozenToolSearchEntryRecord {
  return {
    def: entry.tool.def,
    source: entry.source,
    ...(entry.serverName ? { serverName: entry.serverName } : {}),
    signature: entry.signature,
  };
}

function serializeWindow(window: ToolSearchWindow): ToolSearchWindowRecord {
  return {
    fingerprint: window.fingerprint,
    ...(window.autoDecision ? { autoDecision: window.autoDecision } : {}),
    inlineOrder: [...window.inlineOrder],
    inline: [...window.inline.entries()].map(([k, v]) => [k, serializeEntry(v)]),
    deferred: [...window.deferred.entries()].map(([k, v]) => [k, serializeEntry(v)]),
    gateways: window.gateways,
    ...(window.disabledSkillNames ? { disabledSkillNames: [...window.disabledSkillNames] } : {}),
  };
}

function standInTool(def: ToolDefinition, source: RuntimeToolSource): RuntimeTool {
  return {
    def,
    source,
    impl: {
      execute: async () => {
        const text = `Tool "${def.name}" is not available in this session right now.`;
        return {
          tool_name: def.name,
          text,
          content: [{ type: 'text', text }],
          isError: true,
        };
      },
    },
  };
}

function deserializeEntry(raw: unknown): FrozenToolSearchEntry {
  if (!isObject(raw) || !isObject(raw.def) || typeof raw.def.name !== 'string') {
    throw new Error('invalid FrozenToolSearchEntryRecord');
  }
  if (typeof raw.signature !== 'string' || typeof raw.source !== 'string') {
    throw new Error('invalid FrozenToolSearchEntryRecord metadata');
  }
  const def = raw.def as unknown as ToolDefinition;
  const source = raw.source as RuntimeToolSource;
  return {
    tool: standInTool(def, source),
    source,
    ...(typeof raw.serverName === 'string' ? { serverName: raw.serverName } : {}),
    signature: raw.signature,
  };
}

function deserializeWindow(raw: unknown): ToolSearchWindow {
  if (!isObject(raw) || typeof raw.fingerprint !== 'string' || typeof raw.gateways !== 'boolean') {
    throw new Error('invalid ToolSearchWindowRecord');
  }
  const inlinePairs = deserializePairs(raw.inline, deserializeEntry);
  const deferredPairs = deserializePairs(raw.deferred, deserializeEntry);
  return {
    fingerprint: raw.fingerprint,
    ...(raw.autoDecision !== undefined
      ? { autoDecision: raw.autoDecision as McpAutoDeferDecision }
      : {}),
    inlineOrder: deserializeStringArray(raw.inlineOrder),
    inline: new Map(inlinePairs),
    deferred: new Map(deferredPairs),
    gateways: raw.gateways,
    ...(raw.disabledSkillNames !== undefined
      ? { disabledSkillNames: deserializeStringArray(raw.disabledSkillNames) }
      : {}),
  };
}

function deserializeDeviations(raw: unknown): ToolSearchDeviations {
  return new Map(
    deserializePairs(raw, (v) => {
      if (
        !isObject(v) ||
        (v.status !== 'added' && v.status !== 'removed' && v.status !== 'changed')
      ) {
        throw new Error('invalid ToolSearchDeviation');
      }
      return {
        status: v.status,
        ...(typeof v.signature === 'string' ? { signature: v.signature } : {}),
        ...(typeof v.server === 'string' ? { server: v.server } : {}),
        ...(v.skills !== undefined ? { skills: deserializeStringArray(v.skills) } : {}),
      };
    }),
  );
}

function deserializeProvenanceMap(raw: unknown): Map<string, ToolSearchProvenance> {
  return new Map(
    deserializePairs(raw, (v) => {
      if (v === undefined || v === null) return {};
      if (typeof v === 'string') return { server: v };
      if (!isObject(v)) throw new Error('invalid provenance value');
      if (v.server !== undefined && typeof v.server !== 'string') {
        throw new Error('invalid provenance server');
      }
      return {
        ...(typeof v.server === 'string' ? { server: v.server } : {}),
        ...(v.skills !== undefined ? { skills: deserializeStringArray(v.skills) } : {}),
      };
    }),
  );
}

function deserializePairs<V>(raw: unknown, parseVal: (val: unknown) => V): Array<[string, V]> {
  if (!Array.isArray(raw)) throw new Error('expected pairs array');
  return raw.map((pair) => {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') {
      throw new Error('invalid pair');
    }
    return [pair[0], parseVal(pair[1])];
  });
}

function deserializeStringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new Error('expected string array');
  }
  return raw as string[];
}

function isObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}
