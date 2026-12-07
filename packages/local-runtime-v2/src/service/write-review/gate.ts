import { dialogReviewUnavailable } from '@mavis/shared/local-runtime-safety';
import { SAFETY_SCENE, type SafetyCheckResult, type SafetyScene } from '../content-safety/index.js';
import {
  WriteReviewBlockedError,
  type WriteReviewDegradedReason,
  type WriteReviewHit,
  type WriteReviewOutcome,
  type WriteReviewPort,
} from './contracts.js';
import { narrowBlockedSpan, trimSpan, type SpanProbe } from './narrow.js';

export interface WriteReviewGateOptions {
  /** The review transport. Absent means the host wired no safety: every write fails open. */
  readonly review?: WriteReviewPort;
  readonly scene?: SafetyScene;
  /** Cap on the extra review calls spent locating a blocked substring. */
  readonly maxProbes?: number;
  /** Records a write that went ahead without a verdict, so a degraded write is never silent. */
  readonly onDegraded?: (info: {
    readonly reason: WriteReviewDegradedReason;
    readonly scene: SafetyScene;
    readonly length: number;
  }) => void;
  /**
   * A review a `checkAll` deadline left behind came back refusing. Its text was already let
   * through as `deadline`; this logs it (no text, as above). The caller that can act on it, by
   * hiding what was written, passes `onLateRefusal` to that `checkAll` call.
   */
  readonly onLateRefusal?: (info: { readonly scene: SafetyScene; readonly length: number }) => void;
  readonly warn?: (error: unknown) => void;
}

type DegradedSink = NonNullable<WriteReviewGateOptions['onDegraded']>;

interface WriteReviewCheckOptions {
  /**
   * False judges only: a refusal is reported as the whole text, with no narrowing calls. For a
   * review nobody can act on a location from (a compactor operation that is dropped anyway).
   */
  readonly locate?: boolean;
  /**
   * `checkAll` only. Once this settles, a text still without an answer is let through as
   * `allow-degraded` (`deadline`) instead of being waited for, each text on its own: a verdict
   * that is already in still counts. Every text is still reviewed: reviews already sent run to
   * their end, and texts still queued are sent afterwards under the same concurrency cap. A
   * refusal arriving after the caller stopped waiting goes to `onLateRefusal`. Implies
   * `locate: false`: a review left behind must not narrow in the background. Must not reject.
   */
  readonly until?: Promise<unknown>;
  /**
   * `checkAll` with `until` only: a text the deadline let through came back refused. `index` is
   * its position in `texts`; the caller hides whatever it wrote from that text.
   */
  readonly onLateRefusal?: (index: number) => void;
}

/** One reviewed field of a write, and what the refusal message calls it. */
interface WriteReviewField {
  readonly text: string;
  readonly label: string;
}

export interface WriteReviewGate {
  check(text: string, options?: WriteReviewCheckOptions): Promise<WriteReviewOutcome>;
  /** Throws `WriteReviewBlockedError` when the text must not be written; resolves otherwise. */
  assertWritable(text: string, label: string): Promise<void>;
  /**
   * Reviews every field of one write together, at most `MAX_REVIEWS_IN_FLIGHT` at a time, and
   * throws for the first refused field in the given order, so the wait is about one review
   * rather than one per field. Resolves when every field may be written.
   */
  assertAllWritable(fields: readonly WriteReviewField[]): Promise<void>;
  /** `check` over several texts with the same concurrency cap; outcomes in input order. */
  checkAll(
    texts: readonly string[],
    options?: WriteReviewCheckOptions,
  ): Promise<readonly WriteReviewOutcome[]>;
}

/** Cap on the reviews one write sends at once; a long section list must not flood the gateway. */
const MAX_REVIEWS_IN_FLIGHT = 4;

/** Runs `run` over `items` with at most `limit` pending at once; results keep input order. */
async function boundedMap<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * What a verdict means for a durable write.
 *
 * Only a content verdict blocks. A transport failure, a gateway 5xx and an expired token all
 * mean the text was never judged, and treating them as "no" would strand the ledger — the one
 * thing Bunny needs in order to keep working — behind an outage. They fail open and are
 * recorded instead.
 */
function verdictOf(result: SafetyCheckResult): 'allow' | 'block' | 'unavailable' {
  if (result.pass) return 'allow';
  // The same "no verdict" split dialog review uses, so the two never disagree on a result.
  return dialogReviewUnavailable(result) ? 'unavailable' : 'block';
}

function degradedReason(result: SafetyCheckResult): WriteReviewDegradedReason {
  return result.errorKind === 'api_error' || result.errorKind === 'auth_error'
    ? result.errorKind
    : 'local_error';
}

export function createWriteReviewGate(options: WriteReviewGateOptions): WriteReviewGate {
  const scene = options.scene ?? SAFETY_SCENE.BunnyLedgerText;

  const reviewOnce = async (text: string): Promise<SafetyCheckResult | undefined> => {
    if (!options.review) return undefined;
    try {
      return await options.review.review(text, scene);
    } catch (error) {
      // A port that throws is still just an outage; the write must not depend on it.
      options.warn?.(error);
      return undefined;
    }
  };

  /** A text the deadline overtook: let through unjudged, and said so. */
  const lateOutcome = (text: string): WriteReviewOutcome => {
    if (!text.trim()) return { kind: 'allow' };
    options.onDegraded?.({ reason: 'deadline', scene, length: text.length });
    return { kind: 'allow-degraded', reason: 'deadline' };
  };

  const reportDegraded: DegradedSink = (info) => options.onDegraded?.(info);

  const check = async (
    text: string,
    checkOptions: WriteReviewCheckOptions = {},
    onDegraded: DegradedSink = reportDegraded,
  ): Promise<WriteReviewOutcome> => {
    // Nothing to judge, and nothing to store that could be replayed into a later prompt.
    if (!text.trim()) return { kind: 'allow' };

    const result = await reviewOnce(text);
    if (!result) {
      // A port that threw is an outage; no port at all means the host wired no safety.
      const reason: WriteReviewDegradedReason = options.review ? 'local_error' : 'no-port';
      onDegraded({ reason, scene, length: text.length });
      return { kind: 'allow-degraded', reason };
    }
    const verdict = verdictOf(result);
    if (verdict === 'allow') return { kind: 'allow' };
    if (verdict === 'unavailable') {
      const reason = degradedReason(result);
      onDegraded({ reason, scene, length: text.length });
      return { kind: 'allow-degraded', reason };
    }

    // Blocked. The gateway names no substring, so narrow one out of the same text: the writer
    // is told where to rewrite. The location is only reported, never stored.
    if (checkOptions.locate === false) return { kind: 'block', hit: unlocated(text) };
    return { kind: 'block', hit: await locate(text) };
  };

  const probe: SpanProbe = async (slice) => {
    if (!slice.trim()) return false;
    const sliceResult = await reviewOnce(slice);
    if (!sliceResult) return undefined;
    const sliceVerdict = verdictOf(sliceResult);
    if (sliceVerdict === 'unavailable') return undefined;
    return sliceVerdict === 'block';
  };

  const unlocated = (text: string): WriteReviewHit => ({
    fragment: text,
    index: 0,
    length: text.length,
    scene,
    located: false,
  });

  const locate = async (text: string): Promise<WriteReviewHit> => {
    try {
      const span = await narrowBlockedSpan(text, probe, { maxProbes: options.maxProbes });
      const window = span ? trimSpan(text, span) : { fragment: text, index: 0 };
      // A window narrowing could not finish is still a real blocked range, reported as one.
      return {
        fragment: window.fragment,
        index: window.index,
        length: window.fragment.length,
        scene,
        located: span?.exact === true,
      };
    } catch (error) {
      // Narrowing is a convenience; a failure inside it must still refuse the write.
      options.warn?.(error);
      return unlocated(text);
    }
  };

  const checkAll = async (texts: readonly string[], checkOptions?: WriteReviewCheckOptions) => {
    const until = checkOptions?.until;
    if (!until)
      return boundedMap(texts, MAX_REVIEWS_IN_FLIGHT, (text) => check(text, checkOptions));
    // A deadline only judges (see `until`), whatever `locate` the caller passed.
    const judgeOnly = { ...checkOptions, locate: false };
    let returned = false;
    // A text the deadline overtook already counts as `deadline`: it must not report a second
    // degraded reason when its review finally fails.
    const whileOpen: DegradedSink = (info) => {
      if (!returned) reportDegraded(info);
    };
    const settled: (WriteReviewOutcome | undefined)[] = [];
    // Every text is sent, those still queued at the deadline included; the caller only stops
    // waiting. Never rejects, so the part that runs on after the return cannot go unhandled.
    const reviews = boundedMap(
      texts.map((text, index) => ({ text, index })),
      MAX_REVIEWS_IN_FLIGHT,
      async ({ text, index }) => {
        try {
          const outcome = await check(text, judgeOnly, whileOpen);
          if (!returned) settled[index] = outcome;
          else if (outcome.kind === 'block') {
            options.onLateRefusal?.({ scene, length: text.length });
            checkOptions?.onLateRefusal?.(index);
          }
        } catch (error) {
          options.warn?.(error);
        }
      },
    );
    await Promise.race([reviews, until]);
    returned = true;
    return texts.map((text, index) => settled[index] ?? lateOutcome(text));
  };

  return {
    check,
    checkAll,
    async assertWritable(text, label) {
      const outcome = await check(text);
      if (outcome.kind === 'block') throw new WriteReviewBlockedError(label, outcome.hit);
    },
    async assertAllWritable(fields) {
      const outcomes = await checkAll(fields.map((field) => field.text));
      const refused = outcomes.findIndex((outcome) => outcome.kind === 'block');
      const outcome = outcomes[refused];
      const field = fields[refused];
      if (outcome?.kind === 'block' && field)
        throw new WriteReviewBlockedError(field.label, outcome.hit);
    },
  };
}
