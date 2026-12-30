import { WriteReviewBlockedError, type WriteReviewGate } from '../../write-review/index.js';
import type { AssignmentWriteReviews } from '../contracts.js';
import { createRefusedCopyMatcher, type RefusedCopyMatcher } from './refused-copy.js';

/** How many recently passed texts are kept, and how many characters they may hold together. */
const MAX_REMEMBERED_TEXTS = 32;
const MAX_REMEMBERED_CHARS = 256_000;

interface RememberingReview extends WriteReviewGate {
  hasExactRefusal(text: string): boolean;
}

/**
 * The one write review every assignment write shares, remembering what it recently let through.
 *
 * The services review a text whole while the caller can still change it (a dispatch's fields in
 * one call, a final reply before it is reported), and the task repository then stores pieces of
 * that same text: a field, the first sentence of the reply. Without the memory every such piece
 * would cost a second review call for words that already passed.
 *
 * A refused text is remembered too, but only as that exact text: the same reply read again (the
 * review task's first message quotes the round it checks) gets the same refusal without a second
 * review call, while any changed or containing text is still reviewed on its own.
 *
 * @internal Exported for focused tests.
 */
export function rememberingWriteReview(gate: WriteReviewGate): WriteReviewGate {
  return createRememberingReview(gate, boundedList<Refusal>());
}

function createRememberingReview(
  gate: WriteReviewGate,
  refused: ReturnType<typeof boundedList<Refusal>>,
  additionalRefusals: readonly (readonly Refusal[])[] = [],
): RememberingReview {
  const passed = boundedList<string>();
  const refusalLists = [refused.items, ...additionalRefusals];
  const exactRefusal = (text: string) => {
    for (const entries of refusalLists) {
      const match = entries.find((entry) => entry.text === text);
      if (match) return match;
    }
    return undefined;
  };
  const remembered = (text: string): WriteReviewOutcome | undefined => {
    const known = exactRefusal(text);
    if (known) return known.outcome;
    return passed.items.some((item) => item.includes(text)) ? { kind: 'allow' } : undefined;
  };
  const remember = (text: string, outcome: WriteReviewOutcome): WriteReviewOutcome => {
    if (outcome.kind === 'block') refused.add({ text, outcome }, text.length);
    // Only a real pass is remembered. A degraded one (outage, deadline) let the text through
    // unjudged: remembered, it would come back as a plain pass and wave the text and its pieces
    // past review after the service recovers.
    else if (outcome.kind === 'allow') passed.add(text, text.length);
    return outcome;
  };
  const check: WriteReviewGate['check'] = async (text, options) =>
    remembered(text) ?? remember(text, await gate.check(text, options));
  // Only what is not remembered goes to the gate, through its own batch and concurrency cap.
  const checkAll: WriteReviewGate['checkAll'] = async (texts, options) => {
    const known = texts.map(remembered);
    const missing = texts.filter((_, index) => !known[index]);
    const fresh = missing.length ? await gate.checkAll(missing, options) : [];
    let next = 0;
    return texts.map((text, index) => {
      const outcome = known[index];
      if (outcome) return outcome;
      const reviewed = fresh[next++];
      return reviewed ? remember(text, reviewed) : { kind: 'allow' };
    });
  };
  return {
    check,
    checkAll,
    hasExactRefusal: (text) => exactRefusal(text) !== undefined,
    async assertWritable(text, label) {
      const outcome = await check(text);
      if (outcome.kind === 'block') throw new WriteReviewBlockedError(label, outcome.hit);
    },
    async assertAllWritable(fields) {
      const outcomes = await checkAll(fields.map((field) => field.text));
      const index = outcomes.findIndex((outcome) => outcome.kind === 'block');
      const outcome = outcomes[index];
      const field = fields[index];
      if (outcome?.kind === 'block' && field)
        throw new WriteReviewBlockedError(field.label, outcome.hit);
    },
  };
}

/**
 * Each task field's gate, remembering per gate: a pass under one scene is not another's. Fields
 * that share one gate share its memory too, so they stay one gate a dispatch is reviewed through.
 */
export function rememberingAssignmentReviews(gates: AssignmentWriteReviews): {
  writes: AssignmentWriteReviews;
  taskRead: RememberingReview & { getRefusedCopyMatcher(): RefusedCopyMatcher | undefined };
} {
  const refusedReports = boundedList<Refusal>();
  const refusedVerdicts = boundedList<Refusal>();
  const wrapped = new Map<WriteReviewGate, WriteReviewGate>([
    [gates.report, createRememberingReview(gates.report, refusedReports)],
  ]);
  if (gates.verdict !== gates.report)
    wrapped.set(gates.verdict, createRememberingReview(gates.verdict, refusedVerdicts));
  const of = (gate: WriteReviewGate): WriteReviewGate => {
    const known = wrapped.get(gate) ?? rememberingWriteReview(gate);
    wrapped.set(gate, known);
    return known;
  };
  const writes: AssignmentWriteReviews = {
    taskTitle: of(gates.taskTitle),
    taskGoal: of(gates.taskGoal),
    doneWhen: of(gates.doneWhen),
    userWords: of(gates.userWords),
    summary: of(gates.summary),
    cancelReason: of(gates.cancelReason),
    report: of(gates.report),
    verdict: of(gates.verdict),
    ...(gates.isByokSession ? { isByokSession: gates.isByokSession } : {}),
    ...(gates.isByokModel ? { isByokModel: gates.isByokModel } : {}),
    ...(gates.isByokDispatch ? { isByokDispatch: gates.isByokDispatch } : {}),
    ...(gates.currentRoot ? { currentRoot: gates.currentRoot } : {}),
  };
  // A page refusal can be large. Cache it separately so reads cannot evict refused replies.
  const taskRead = {
    ...createRememberingReview(gates.report, boundedList<Refusal>(), [
      refusedReports.items,
      refusedVerdicts.items,
    ]),
    getRefusedCopyMatcher() {
      const refused = [...refusedReports.items, ...refusedVerdicts.items];
      return createRefusedCopyMatcher(refused.map((entry) => entry.text));
    },
  };
  return { writes, taskRead };
}

type WriteReviewOutcome = Awaited<ReturnType<WriteReviewGate['check']>>;
interface Refusal {
  readonly text: string;
  readonly outcome: WriteReviewOutcome;
}

/** The most recent entries, within the count and character bounds above. */
function boundedList<T>(): { readonly items: T[]; add(item: T, size: number): void } {
  const items: T[] = [];
  const sizes: number[] = [];
  let chars = 0;
  return {
    items,
    add(item, size) {
      if (size > MAX_REMEMBERED_CHARS) return;
      items.push(item);
      sizes.push(size);
      chars += size;
      while (items.length > MAX_REMEMBERED_TEXTS || chars > MAX_REMEMBERED_CHARS) {
        items.shift();
        chars -= sizes.shift() ?? 0;
      }
    },
  };
}
