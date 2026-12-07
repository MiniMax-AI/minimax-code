import { stateUnreadableLine } from '../../coordinator-text/index.js';

/**
 * The optional parts of a Bunny main-conversation Turn (emergency rebuild
 * spec 7.1). While the emergency rebuild is in effect, a part that cannot be
 * read is left out on its own: the delta block says so in one line (7.2), the
 * part keeps its delivery baseline so it comes once it reads again, and the
 * skip is traced (12.1). Otherwise each part fails or drops as it always has.
 */
export type OptionalInjectionItem =
  | 'task_view'
  | 'previous_turn_start'
  | 'space_list'
  | 'ledger'
  | 'overview'
  | 'ui_view'
  | 'recall_precheck'
  | 'space_context'
  | 'reminders'
  | 'memory';

/** One part a Turn left out; the trace and diagnostics record carry IDs, enums and counts only. */
export interface OptionalInjectionSkip {
  readonly sessionId: string;
  readonly turnId: string;
  readonly item: OptionalInjectionItem;
  /** Entries left out: spaces whose context.md, or reminders, could not be read; 1 otherwise. */
  readonly count: number;
}

/**
 * Parts only a full block carries, or that come once: when one of them cannot
 * be read while it is due, the baseline records it as owed, and later blocks
 * carry it as a full block would until it reads (spec 7.2).
 */
export type OwedPart = 'tasks' | 'ledger' | 'overview' | 'first_meeting' | 'first_use';

const OWED_KEY = 'owed:';
const OWED = 'owed';

/** The parts the baseline records as owed. */
export function owedParts(baseline: ReadonlyMap<string, string> | undefined): Set<OwedPart> {
  const owed = new Set<OwedPart>();
  for (const key of baseline?.keys() ?? []) {
    if (key.startsWith(OWED_KEY)) owed.add(key.slice(OWED_KEY.length) as OwedPart);
  }
  return owed;
}

/**
 * The baseline change for a part that was due: unread while unreadable parts
 * are skipped records it as owed; otherwise an owed mark is cleared, so a part
 * is never owed once the emergency rebuild is off. A part that was not due
 * changes nothing.
 */
export function settleOwed(
  updates: Map<string, string | null>,
  part: OwedPart,
  state: {
    readonly due: boolean;
    readonly delivered: boolean;
    readonly owed: boolean;
    readonly skip: boolean;
  },
): void {
  if (!state.due) return;
  if (!state.delivered && state.skip) updates.set(`${OWED_KEY}${part}`, OWED);
  else if (state.owed) updates.set(`${OWED_KEY}${part}`, null);
}

/** A read that either gave its value or was left out. */
export type OptionalRead<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

/**
 * The reads of one Turn's optional parts, and what was left out. `skip`: the
 * emergency rebuild is in effect and an unreadable part is skipped on its own.
 */
export class OptionalReads {
  private readonly left = new Map<OptionalInjectionItem, { count: number; detail?: string }>();

  constructor(readonly skip: boolean) {}

  /** A part whose failed read fails the whole block when parts are not skipped. */
  async read<T>(item: OptionalInjectionItem, read: () => Promise<T>): Promise<OptionalRead<T>> {
    if (!this.skip) return { ok: true, value: await read() };
    try {
      return { ok: true, value: await read() };
    } catch {
      this.leave(item);
      return { ok: false };
    }
  }

  readSync<T>(item: OptionalInjectionItem, read: () => T): OptionalRead<T> {
    if (!this.skip) return { ok: true, value: read() };
    try {
      return { ok: true, value: read() };
    } catch {
      this.leave(item);
      return { ok: false };
    }
  }

  /** A part left out without a word when parts are not skipped. */
  readQuietly<T>(item: OptionalInjectionItem, read: () => T): OptionalRead<T> {
    try {
      return { ok: true, value: read() };
    } catch {
      if (this.skip) this.leave(item);
      return { ok: false };
    }
  }

  /** Records `count` entries of `item` as left out; `detail` names them in the line. */
  leave(item: OptionalInjectionItem, count = 1, detail?: string): void {
    if (!this.skip) return;
    const previous = this.left.get(item);
    const details = [previous?.detail, detail].filter(Boolean).join('、');
    this.left.set(item, {
      count: (previous?.count ?? 0) + count,
      ...(details ? { detail: details } : {}),
    });
  }

  has(item: OptionalInjectionItem): boolean {
    return this.left.has(item);
  }

  /** The delta block line of `item` when it was left out, otherwise none. */
  lines(item: OptionalInjectionItem): string[] {
    const left = this.left.get(item);
    if (!left) return [];
    return [stateUnreadableLine(item, left.detail)];
  }

  /** Everything left out, in the order it was found. */
  skipped(): readonly { readonly item: OptionalInjectionItem; readonly count: number }[] {
    return [...this.left].map(([item, left]) => ({ item, count: left.count }));
  }
}

/** The delta block line of a part left out outside the block's own reads (memory). */
export function unreadableLine(item: OptionalInjectionItem): string {
  return stateUnreadableLine(item);
}
