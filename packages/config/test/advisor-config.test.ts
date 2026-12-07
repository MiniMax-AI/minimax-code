import { describe, expect, it, vi } from 'vitest';

import {
  ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
  parseAdvisorConfigFields,
  parseAdvisorRemotePolicy,
  resolveAdvisorDefaultEnabled,
  resolveAdvisorEnabled,
  resolveAdvisorJoin,
  resolveAdvisorReviewEverySteps,
  type AdvisorSwitchConfigView,
} from '../src/advisor-config.js';
import { withEffectiveAdvisor } from '../src/advisor-switch.js';

const PRESET = 'cn-prod';
const OFFICIAL = {
  options: { authMode: 'managed-login', baseURL: 'https://agent.minimax.cn' },
  models: { 'MiniMax-M3': {}, 'MiniMax-M3.1': {} },
};
const OWN = { options: { baseURL: 'https://provider.example.com/v1' }, models: { critic: {} } };

describe('resolveAdvisorDefaultEnabled', () => {
  it.each<[string, AdvisorSwitchConfigView, boolean]>([
    ['only the signed-in official catalog', { provider: { minimax: OFFICIAL } }, false],
    [
      'a MiniMax API key alone',
      { provider: { minimax: OFFICIAL }, minimaxModelSource: 'minimax_api_key', minimax_api: { apiKey: 'k' } },
      false,
    ],
    [
      'an official model the catalog recommends',
      { provider: { minimax: { ...OFFICIAL, models: { 'MiniMax-M3': { advisorRecommended: true } } } } },
      true,
    ],
    [
      'a recommended official model the user disabled',
      {
        provider: {
          minimax: { ...OFFICIAL, models: { 'MiniMax-M3': { advisorRecommended: true, enabled: false } } },
        },
      },
      false,
    ],
    ['a custom provider with an enabled model', { custom_provider: { work: OWN } }, true],
    ['a disabled custom provider', { custom_provider: { work: { ...OWN, enabled: false } } }, false],
    ['a custom provider whose models are all off', { custom_provider: { work: { models: { critic: { enabled: false } } } } }, false],
    ['a withdrawn subscription', { custom_provider: { codex: { ...OWN, withdrawn: true } } }, false],
    [
      'a generated legacy MiniMax alias',
      { custom_provider: { 'minimax-legacy': { options: { baseURL: 'https://agent.minimax.cn' }, models: { 'MiniMax-M3': {} } } } },
      false,
    ],
    ['a hand-configured provider', { provider: { minimax: OFFICIAL, acme: OWN } }, true],
    [
      'a hand-configured MiniMax provider with an API key',
      { provider: { minimax: { ...OFFICIAL, options: { authMode: 'api-key', apiKey: 'k' } } } },
      false,
    ],
  ])('with %s', (_label, config, expected) => {
    expect(resolveAdvisorDefaultEnabled(config, PRESET)).toBe(expected);
  });
});

describe('resolveAdvisorEnabled', () => {
  it('keeps the user choice over the default both ways', () => {
    expect(resolveAdvisorEnabled({ custom_provider: { work: OWN }, advisor: { enabled: false } }, PRESET)).toBe(false);
    expect(resolveAdvisorEnabled({ provider: { minimax: OFFICIAL }, advisor: { enabled: true } }, PRESET)).toBe(true);
    expect(resolveAdvisorEnabled({ provider: { minimax: OFFICIAL }, advisor: {} }, PRESET)).toBe(false);
  });
});

describe('parseAdvisorConfigFields', () => {
  it('keeps only an explicit boolean switch, so an unset one stays unset', () => {
    expect(parseAdvisorConfigFields({ advisor: { enabled: false } }).advisor).toEqual({ enabled: false });
    expect(parseAdvisorConfigFields({ advisor: { enabled: 'yes' } }).advisor).toEqual({});
    expect(parseAdvisorConfigFields({}).advisor).toEqual({});
  });

  it('keeps a valid review mode and interval, and drops each bad one on its own', () => {
    expect(
      parseAdvisorConfigFields({ advisor: { enabled: true, mode: 'proactive', reviewEverySteps: 5 } })
        .advisor,
    ).toEqual({ enabled: true, mode: 'proactive', reviewEverySteps: 5 });
    expect(
      parseAdvisorConfigFields({ advisor: { enabled: true, mode: 'often', reviewEverySteps: 0 } })
        .advisor,
    ).toEqual({ enabled: true });
    expect(parseAdvisorConfigFields({ advisor: { reviewEverySteps: 2.5 } }).advisor).toEqual({});
  });
});

describe('resolveAdvisorReviewEverySteps', () => {
  it('has no interval in tool mode, the default one without a valid interval, else the chosen one', () => {
    expect(resolveAdvisorReviewEverySteps({})).toBeUndefined();
    expect(resolveAdvisorReviewEverySteps({ advisor: { mode: 'tool', reviewEverySteps: 3 } })).toBeUndefined();
    expect(resolveAdvisorReviewEverySteps({ advisor: { mode: 'proactive' } })).toBe(
      ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
    );
    expect(resolveAdvisorReviewEverySteps({ advisor: { mode: 'proactive', reviewEverySteps: -1 } })).toBe(
      ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
    );
    expect(resolveAdvisorReviewEverySteps({ advisor: { mode: 'proactive', reviewEverySteps: 3 } })).toBe(3);
  });
});

describe('parseAdvisorRemotePolicy', () => {
  it('reads the Apollo snake_case fields and their camelCase spelling', () => {
    expect(parseAdvisorRemotePolicy({ default_mode: 'proactive', default_review_every_steps: 4 })).toEqual({
      defaultMode: 'proactive',
      defaultReviewEverySteps: 4,
    });
    expect(parseAdvisorRemotePolicy({ defaultMode: 'tool', defaultReviewEverySteps: 20 })).toEqual({
      defaultMode: 'tool',
      defaultReviewEverySteps: 20,
    });
  });

  it('drops each invalid field on its own and never throws on a malformed value', () => {
    expect(parseAdvisorRemotePolicy({ default_mode: 'often', default_review_every_steps: 6 })).toEqual({
      defaultReviewEverySteps: 6,
    });
    expect(parseAdvisorRemotePolicy({ default_mode: 'proactive', default_review_every_steps: 0 })).toEqual({
      defaultMode: 'proactive',
    });
    expect(parseAdvisorRemotePolicy({ default_review_every_steps: 1001 })).toEqual({});
    expect(parseAdvisorRemotePolicy({ default_review_every_steps: '10' })).toEqual({});
    for (const raw of [undefined, null, 'proactive', 3, [], ['proactive']]) {
      expect(parseAdvisorRemotePolicy(raw)).toEqual({});
    }
  });

  it('reports each dropped value, so a misconfigured key is not mistaken for an absent one', () => {
    const warn = vi.fn();
    parseAdvisorRemotePolicy({ default_mode: 'Proactive', default_review_every_steps: '5' }, warn);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      'default_mode "Proactive" is not "tool" or "proactive"; ignoring it',
      'default_review_every_steps "5" is not an integer from 1 to 1000; ignoring it',
    ]);
    warn.mockClear();
    parseAdvisorRemotePolicy('proactive', warn);
    expect(warn).toHaveBeenCalledWith('agent_config.advisor is not an object; ignoring it');
    warn.mockClear();
    parseAdvisorRemotePolicy(undefined, warn);
    parseAdvisorRemotePolicy({ default_mode: 'tool' }, warn);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('resolveAdvisorJoin', () => {
  const remote = { defaultMode: 'proactive', defaultReviewEverySteps: 4 } as const;

  it('uses the built-in tool mode and interval with no choice and no policy', () => {
    expect(resolveAdvisorJoin(undefined, undefined)).toEqual({
      mode: 'tool',
      reviewEverySteps: ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
    });
  });

  it('fills each field the user never chose from the policy', () => {
    expect(resolveAdvisorJoin({}, remote)).toEqual({ mode: 'proactive', reviewEverySteps: 4 });
    // Choosing only the mode keeps the policy's interval, and the other way round.
    expect(resolveAdvisorJoin({ mode: 'proactive' }, { defaultReviewEverySteps: 7 })).toEqual({
      mode: 'proactive',
      reviewEverySteps: 7,
    });
    expect(resolveAdvisorJoin({ reviewEverySteps: 3 }, remote)).toEqual({
      mode: 'proactive',
      reviewEverySteps: 3,
    });
  });

  it('keeps the explicit choice over the policy, field by field', () => {
    expect(resolveAdvisorJoin({ mode: 'tool', reviewEverySteps: 12 }, remote)).toEqual({
      mode: 'tool',
      reviewEverySteps: 12,
    });
  });

  it('does not read an explicit advisor.enabled as a choice of mode', () => {
    expect(resolveAdvisorJoin({ enabled: true } as { mode?: unknown }, remote)).toEqual({
      mode: 'proactive',
      reviewEverySteps: 4,
    });
  });

  it('treats an invalid explicit field as unset and an invalid policy as absent', () => {
    expect(resolveAdvisorJoin({ mode: 'often', reviewEverySteps: 0 }, remote)).toEqual({
      mode: 'proactive',
      reviewEverySteps: 4,
    });
    const invalid = { defaultMode: 'often', defaultReviewEverySteps: -1 } as never;
    expect(resolveAdvisorJoin({}, invalid)).toEqual({
      mode: 'tool',
      reviewEverySteps: ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
    });
  });
});

describe('withEffectiveAdvisor', () => {
  // `beta.advisor: false` pins the switch, so these cases read only the join fields.
  const base = { beta: { advisor: false } };

  it('fills the effective mode and interval next to the switch from the remote default', () => {
    expect(
      withEffectiveAdvisor(
        { ...base, advisor: { enabled: true } },
        { defaultMode: 'proactive', defaultReviewEverySteps: 5 },
      ).advisor,
    ).toEqual({ enabled: false, mode: 'proactive', reviewEverySteps: 5 });
  });

  it('keeps the built-in default without a policy and the explicit choice over one', () => {
    expect(withEffectiveAdvisor(base).advisor).toEqual({
      enabled: false,
      mode: 'tool',
      reviewEverySteps: ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
    });
    expect(
      withEffectiveAdvisor({ ...base, advisor: { mode: 'tool' } }, { defaultMode: 'proactive' })
        .advisor,
    ).toEqual({ enabled: false, mode: 'tool', reviewEverySteps: ADVISOR_REVIEW_DEFAULT_EVERY_STEPS });
  });

  it('gives the same answer when an effective snapshot is filled again', () => {
    const once = withEffectiveAdvisor(base, { defaultMode: 'proactive', defaultReviewEverySteps: 5 });
    expect(withEffectiveAdvisor(once).advisor).toEqual(once.advisor);
    expect(resolveAdvisorReviewEverySteps(once)).toBe(5);
  });
});
