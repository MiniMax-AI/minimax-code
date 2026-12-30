import type { Json, SiteMatcherField } from '@mavis/shared/plugin-extension';
import {
  defineExactKeySet,
  defineExactObserveMatchers,
  type MethodNameOf,
} from '../sdk/contracts/exact-table.js';
import type { BunnyObserveEventName, BunnyObserveEvents, ExtensionBunny } from './contracts.js';

export const BUNNY_DOMAIN = 'bunny';

const BUNNY_CONTEXT_METHODS = defineExactKeySet<MethodNameOf<ExtensionBunny>>()({
  matters: true,
  assignments: true,
  ledger: true,
  schedules: true,
  artifacts: true,
  search: true,
  navigate: true,
});

export const BUNNY_CONTEXT_DOMAINS = Object.freeze({
  bunny: BUNNY_CONTEXT_METHODS,
});

export type BunnyCall = `bunny.${keyof ExtensionBunny}`;
export const BUNNY_CALLS: readonly BunnyCall[] = Object.freeze(
  (Object.keys(BUNNY_CONTEXT_METHODS) as (keyof ExtensionBunny)[]).map(
    (method): BunnyCall => `${BUNNY_DOMAIN}.${method}`,
  ),
);

const BUNNY_OBSERVE_EVENT_MATCHERS = defineExactObserveMatchers<BunnyObserveEvents>()({
  'bunny.turn.start': [],
  'bunny.turn.complete': [],
  'bunny.reply': [],
  'bunny.assignment.updated': [{ name: 'state', required: false }],
  'bunny.matter.updated': [{ name: 'spaceId', required: false }],
  'bunny.assignment.verdict': [],
  'bunny.ledger.updated': [{ name: 'kind', required: false }],
  'bunny.artifact.updated': [
    { name: 'spaceId', required: false },
    { name: 'role', required: false },
  ],
  'bunny.schedule.fired': [{ name: 'kind', required: false }],
  'bunny.reaction.updated': [],
});

export const BUNNY_OBSERVE_EVENT_SPECS: readonly {
  readonly event: BunnyObserveEventName;
  readonly matcherFields: readonly SiteMatcherField[];
}[] = Object.freeze(
  (
    Object.entries(BUNNY_OBSERVE_EVENT_MATCHERS) as [
      BunnyObserveEventName,
      readonly SiteMatcherField[],
    ][]
  ).map(([event, matcherFields]) => Object.freeze({ event, matcherFields })),
);

export function isBunnyCall(name: string): name is BunnyCall {
  return BUNNY_CALLS.some((call) => call === name);
}

export function bunnyOptions(bunny?: Partial<ExtensionBunny>) {
  return bunny ? { bunny } : {};
}

export function bunnyContext(
  remote: (name: BunnyCall, args: readonly Json[]) => Promise<Json | undefined>,
  toJson: (value: unknown, label: string) => Json,
) {
  const call = async (name: BunnyCall, arg?: object) =>
    (await remote(name, arg === undefined ? [] : [toJson(arg, name)])) as never;
  const bunny: ExtensionBunny = {
    matters: () => call('bunny.matters'),
    assignments: (filter) => call('bunny.assignments', filter),
    ledger: (filter) => call('bunny.ledger', filter),
    schedules: () => call('bunny.schedules'),
    artifacts: (args) => call('bunny.artifacts', args),
    search: (args) => call('bunny.search', args),
    navigate: (target) => call('bunny.navigate', target),
  };
  return { bunny: Object.freeze(bunny) };
}
