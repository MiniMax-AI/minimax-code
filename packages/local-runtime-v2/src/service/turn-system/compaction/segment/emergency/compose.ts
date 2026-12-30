import type { AgentMessage } from '@earendil-works/pi-agent-core';

import { resolveEmergencySafetySummaryNote } from '../../../../coordinator-text/index.js';
import type {
  SegmentHeaderMaterial,
  SegmentRebuildShares,
  SegmentRecord,
  SegmentRecordFacts,
  TokenCounter,
} from '../algorithm/contracts.js';
import {
  buildHeaderMessage,
  renderHandoffHeader,
  type RenderedHandoffHeader,
} from '../algorithm/handoff-header.js';
import { isRetainedFinalReply, planRetention } from '../algorithm/retention.js';
import { coordinatorVisibleTexts, failedToolCallIds } from '../algorithm/transcript.js';
import type { EmergencyRebuildLevel } from '../ports.js';
import { levelCounter, type EmergencyEntry } from './content.js';
import { fitIncidents, type CarriedHandoff } from './handoff.js';

export interface EmergencySegment {
  readonly messages: readonly AgentMessage[];
  /** Source index of each message in the active records, or null for a new host record. */
  readonly sourceIndexes: readonly (number | null)[];
  readonly header: RenderedHandoffHeader;
  /** Position of the running Turn's first record in `messages`. */
  readonly turnStart: number;
}

/**
 * What an emergency rebuild keeps below its header (spec 4.1), before its
 * level replaces anything: the retained text of the history before the
 * running Turn (12.4–12.6), the user's words Bunny has not answered yet
 * (4.3), then the running Turn's records. The unanswered words are kept
 * whole and outside the retention shares; the other records of the Turns
 * they started (tool calls and results of a failed or stopped Turn) are
 * recent turns like any other, kept within the share. Every record kept
 * from the active history keeps its source index, in order; delta blocks of
 * earlier Turns are dropped, the running Turn keeps its own. The safety
 * level keeps no retained text (4.4).
 */
export function planEmergencyEntries(input: {
  readonly records: readonly SegmentRecord[];
  /** First record of the running Turn. */
  readonly tailStart: number;
  readonly turnId: string;
  readonly facts: SegmentRecordFacts;
  readonly level: EmergencyRebuildLevel;
  readonly shares: SegmentRebuildShares;
  readonly counter: TokenCounter;
  /** Stored media descriptions by asset ID, for older user words with attachments (12.6). */
  readonly descriptions: ReadonlyMap<string, string>;
  /** Prefix-cached models: thinking bound to the old prefix leaves the retained turns. */
  readonly dropThinking: boolean;
  readonly timestamp: number;
}): EmergencyEntry[] {
  const { records, tailStart, facts } = input;
  const unreplied = unrepliedUserWords(records, tailStart, facts);
  const words: Placed[] = unreplied.map((index) => ({
    at: index,
    entry: {
      message: records[index]!.message,
      source: index,
      record: records[index]!,
      place: 'unreplied',
    },
  }));
  const retained = input.level === 'safety' ? [] : retainedBefore(input, new Set(unreplied));
  const earlier = [...retained, ...words].sort((left, right) => left.at - right.at);
  const turn = records.flatMap((record, index): EmergencyEntry[] => {
    if (index < tailStart) return [];
    if (facts.isDeltaBlock(record.message) && !inTurn(record, input.turnId)) return [];
    return [{ message: record.message, source: index, record, place: 'turn' }];
  });
  return [...earlier.map((item) => item.entry), ...turn];
}

/** An entry with the position in the active records it comes from, for ordering. */
interface Placed {
  readonly at: number;
  readonly entry: EmergencyEntry;
}

/**
 * The retention rules over the history before the running Turn, the
 * unanswered user words left out: they are kept whole on their own.
 */
function retainedBefore(
  input: Parameters<typeof planEmergencyEntries>[0],
  unreplied: ReadonlySet<number>,
): Placed[] {
  const kept = input.records
    .slice(0, input.tailStart)
    .map((record, index) => ({ record, index }))
    .filter(({ index }) => !unreplied.has(index));
  const plan = planRetention({
    records: kept.map(({ record }) => record),
    facts: input.facts,
    counter: levelCounter(input.level, input.counter),
    recentTurnsTokens: input.shares.recentTurns,
    userWordsTokens: input.shares.userWords,
    mediaDescriptions: input.descriptions,
    dropThinking: input.dropThinking,
    timestamp: input.timestamp,
  });
  return plan.items.map((item): Placed => {
    if (item.kind === 'new') {
      return {
        at: kept[item.from]!.index,
        entry: { message: item.message, source: null, place: 'retained' },
      };
    }
    const { index, record } = kept[item.index]!;
    return {
      at: index,
      entry: { message: item.message, source: index, record, place: 'retained' },
    };
  });
}

/** The rebuilt segment: its header, then the entries in order. */
export function assembleEmergencySegment(input: {
  readonly entries: readonly EmergencyEntry[];
  readonly level: EmergencyRebuildLevel;
  readonly carried: CarriedHandoff;
  /** This rebuild's incident note, rendered. */
  readonly incident: string;
  readonly material: SegmentHeaderMaterial;
  readonly shares: SegmentRebuildShares;
  readonly counter: TokenCounter;
  readonly tokensBefore: number;
  readonly timestamp: number;
  readonly formatTime: (ms: number) => string;
}): EmergencySegment {
  const safety = input.level === 'safety';
  const header = renderHandoffHeader({
    checkpoint: { sections: safety ? [] : input.carried.sections },
    material: input.material,
    shares: input.shares,
    counter: input.counter,
    formatTime: input.formatTime,
    incidents: fitIncidents([input.incident, ...input.carried.incidents], input.counter),
    ...(safety ? { noSummaryNote: resolveEmergencySafetySummaryNote() } : {}),
    noteUnreadable: true,
  });
  const firstTurnEntry = input.entries.findIndex((entry) => entry.place === 'turn');
  return {
    messages: [
      buildHeaderMessage(header.summary, input.tokensBefore, input.timestamp),
      ...input.entries.map((entry) => entry.message),
    ],
    sourceIndexes: [null, ...input.entries.map((entry) => entry.source)],
    header,
    turnStart: firstTurnEntry < 0 ? input.entries.length + 1 : firstTurnEntry + 1,
  };
}

/**
 * The user's own words that arrived after Bunny last said something
 * visible, before the running Turn (spec 4.3), in order. Reports, cron and
 * system messages do not count.
 */
function unrepliedUserWords(
  records: readonly SegmentRecord[],
  tailStart: number,
  facts: SegmentRecordFacts,
): number[] {
  const failedCalls = failedToolCallIds(records.map((record) => record.message));
  let lastReply = -1;
  for (let index = tailStart - 1; index >= 0; index -= 1) {
    if (isBunnyReply(records[index]!.message, failedCalls)) {
      lastReply = index;
      break;
    }
  }
  const words: number[] = [];
  for (let index = lastReply + 1; index < tailStart; index += 1) {
    if (isUserWords(records[index]!, facts)) words.push(index);
  }
  return words;
}

function isUserWords(record: SegmentRecord, facts: SegmentRecordFacts): boolean {
  if (record.message.role !== 'user') return false;
  const kind = facts.classifyUser(record);
  return kind === 'typed' || kind === 'questionnaire';
}

/** Bunny's visible words, the retained note of them, or the header that summarizes them. */
function isBunnyReply(message: AgentMessage, failedCalls: ReadonlySet<string>): boolean {
  if (message.role === 'compactionSummary') return true;
  if (message.role === 'assistant') return coordinatorVisibleTexts(message, failedCalls).length > 0;
  return isRetainedFinalReply(message);
}

function inTurn(record: SegmentRecord, turnId: string): boolean {
  return record.turnId === turnId || record.turnId.startsWith(`${turnId}:`);
}
