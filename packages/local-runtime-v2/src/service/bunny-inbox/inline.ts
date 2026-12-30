import type {
  BunnyInbox,
  BunnyInboxEvent,
  BunnyInboxEventInput,
  BunnyInboxEventType,
  BunnyInboxOutcome,
} from './contracts.js';

/**
 * A delivery whose writer waits for its answer (spec 3.5, 4.4): the source writes one event where
 * it called its delivery before, the Worker takes it up in its Session's order and runs that same
 * delivery, and the writer gets what the delivery answered, or its error, as if it had called it
 * itself. The delivery runs once: one that throws is not tried again, the event is given up,
 * logged and counted, and the writer gets the error (spec 3.6). A refusal the source names
 * (`refused`) is an answer, not a failure: the writer gets it at once. Busy rules stay with the
 * source.
 */
export interface BunnyInboxHand {
  hand<T>(
    input: BunnyInboxEventInput,
    deliver: () => Promise<T>,
    outcome: (value: T) => BunnyInboxOutcome,
    refused?: (error: unknown) => boolean,
  ): Promise<T>;
}

/**
 * How a source takes up an event of its type that the previous process left open: the writer that
 * waited for it is gone, so the source delivers it from what the event holds. It answers like any
 * delivery; a throw is tried again by the inbox's own rule.
 */
export type BunnyInboxLeftover = (event: BunnyInboxEvent) => Promise<BunnyInboxOutcome>;

/**
 * Registers the Worker's side of {@link BunnyInboxHand} for `types`, each with how the source takes
 * up an event the previous process left open. Before `ready()` says the inbox takes events up, or
 * when the write is refused, the writer delivers directly; once an event is written, only the
 * Worker delivers it, so one write is never delivered twice by this process. An inbox that closes
 * first ends the event bypassed, and the writer delivers it; one that closes while the Worker
 * delivers it lets that delivery end the event and answer the writer.
 */
export function createBunnyInboxHand(
  inbox: Pick<BunnyInbox, 'register' | 'appendAndWait'>,
  types: Readonly<Partial<Record<BunnyInboxEventType, BunnyInboxLeftover>>>,
  ready: () => boolean,
): BunnyInboxHand {
  const runs = new Map<string, () => Promise<BunnyInboxOutcome>>();
  for (const [type, leftover] of Object.entries(types) as [
    BunnyInboxEventType,
    BunnyInboxLeftover | undefined,
  ][])
    inbox.register(type, {
      process: async (events) => {
        const outcomes: BunnyInboxOutcome[] = [];
        for (const event of events) outcomes.push(await takeUp(runs, event, leftover));
        return outcomes;
      },
    });
  return {
    async hand(input, deliver, outcome, refused) {
      if (!ready()) return deliver();
      let answered:
        | { readonly value: Awaited<ReturnType<typeof deliver>> }
        | { readonly error: unknown }
        | undefined;
      const attempt = async (): Promise<BunnyInboxOutcome> => {
        try {
          const value = await deliver();
          answered = { value };
          return outcome(value);
        } catch (error) {
          answered = { error };
          // A refusal is the delivery's answer; anything else gives the event up (spec 3.6).
          return refused?.(error) === true
            ? { kind: 'skipped', reason: 'refused' }
            : { kind: 'failed', error };
        }
      };
      // Every claim takes up the one delivery: a claim made after an earlier one lapsed waits for
      // it, or gets its answer once it ended, so the delivery never runs twice (spec 3.6).
      let running: Promise<BunnyInboxOutcome> | undefined;
      runs.set(input.dedupeKey, () => {
        running ??= attempt();
        return running;
      });
      try {
        await inbox.appendAndWait(input);
      } catch {
        // Not written, or the inbox closed: the Worker's delivery, if one ran, answered first.
      } finally {
        runs.delete(input.dedupeKey);
      }
      // The inbox stopped waiting for a delivery that still runs: its answer is the writer's.
      if (!answered && running) await running;
      // Never handed to the Worker (not written, or bypassed at close): the writer delivers, once.
      if (!answered) return deliver();
      if ('error' in answered) throw answered.error;
      return answered.value;
    },
  };
}

async function takeUp(
  runs: ReadonlyMap<string, () => Promise<BunnyInboxOutcome>>,
  event: BunnyInboxEvent,
  leftover: BunnyInboxLeftover | undefined,
): Promise<BunnyInboxOutcome> {
  const run = runs.get(event.dedupeKey);
  if (run) return run();
  if (!leftover) return { kind: 'skipped', reason: 'writer-gone' };
  try {
    return await leftover(event);
  } catch (error) {
    return { kind: 'failed', error };
  }
}
