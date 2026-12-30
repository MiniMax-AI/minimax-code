import { describe, expect, it, vi } from 'vitest';
import type { GlobalThreadGoal } from '@mavis/shared/global-events';
import { createTuiChalk } from '../../src/tui/theme/runtime.js';
import {
  TuiGoalBanner,
  formatGoalElapsed,
  formatGoalCompletionReceipt,
  formatGoalSummary,
} from '../../src/tui/features/goal/banner.js';
import { visibleWidth } from '../../src/tui/rendering/text.js';

const activeGoal: GlobalThreadGoal = {
  goalId: 'goal-1',
  sessionId: 'session-1',
  objective: 'Ship TUI Goal support with client-aligned interactions',
  status: 'active',
  createdAt: 10,
  updatedAt: 20,
  tokensUsed: 1200,
  turnsUsed: 3,
  timeUsedSeconds: 42,
  tokenBudget: null,
  statusReason: null,
  hasKickoffAttachments: true,
};

// A banner rendered once at a fixed clock, without colour or animation.
const render = (goal: GlobalThreadGoal, width = 120) => {
  const banner = new TuiGoalBanner({
    animate: false,
    now: () => 100_000,
    chalk: createTuiChalk({ noColor: true }),
  });
  banner.setGoal(goal);
  return banner.render(width);
};

describe('TuiGoalBanner', () => {
  it('stops elapsed-time renders while an interaction owns the viewport', () => {
    vi.useFakeTimers();
    try {
      const requestRender = vi.fn();
      const banner = new TuiGoalBanner({ requestRender });
      banner.setGoal(activeGoal);
      requestRender.mockClear();

      vi.advanceTimersByTime(1_000);
      expect(requestRender).toHaveBeenCalledOnce();

      banner.setAnimationPaused(true);
      requestRender.mockClear();
      vi.advanceTimersByTime(2_000);
      expect(requestRender).not.toHaveBeenCalled();

      banner.setAnimationPaused(false);
      vi.advanceTimersByTime(1_000);
      expect(requestRender).toHaveBeenCalledOnce();

      banner.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows status, monotonic elapsed time, attachments, objective, and lifecycle actions', () => {
    let now = 100_000;
    const requestRender = vi.fn();
    const banner = new TuiGoalBanner({
      now: () => now,
      animate: false,
      requestRender,
      chalk: createTuiChalk({ noColor: true }),
    });

    expect(banner.render(100)).toEqual([]);
    banner.setGoal(activeGoal);
    now += 3_000;

    const lines = banner.render(100);
    expect(lines[0]).toContain('Goal · Active · 45s active · Attachment');
    expect(lines[1]).toContain('1.2K tokens');
    expect(lines[1]).toContain('3 turns');
    expect(lines.join('\n')).toContain(activeGoal.objective);
    expect(lines.join('\n')).toContain('/goal pause');
    expect(lines.join('\n')).toContain('/goal edit');
    expect(lines.join('\n')).toContain('/goal clear');
    expect(requestRender).toHaveBeenCalled();
  });

  it('keeps the hour rollover and Goal receipts in the same format', () => {
    let now = 100_000;
    const banner = new TuiGoalBanner({ now: () => now, animate: false });
    banner.setGoal({ ...activeGoal, timeUsedSeconds: 3_599 });
    expect(banner.render(100).join('\n')).toContain('59min59s active');
    now += 1_000;
    expect(banner.render(100).join('\n')).toContain('1h0min0s active');

    const goal = { ...activeGoal, timeUsedSeconds: 7_770 };
    banner.setGoal(goal);
    expect(banner.render(100).join('\n')).toContain('2h9min30s active');
    expect(banner.render(24).every((line) => visibleWidth(line) <= 24)).toBe(true);
    expect(formatGoalSummary(goal)).toContain('Time used: 2h9min30s');
    expect(formatGoalCompletionReceipt({ ...goal, status: 'complete' })).toContain('2h9min30s');
  });

  it('keeps paused time still and fits narrow terminals', () => {
    let now = 200_000;
    const banner = new TuiGoalBanner({
      now: () => now,
      animate: false,
      chalk: createTuiChalk({ noColor: true }),
    });
    banner.setGoal({ ...activeGoal, status: 'paused', timeUsedSeconds: 62 });
    now += 30_000;

    const lines = banner.render(24);
    expect(lines.join('\n')).toContain('1min2s');
    expect(lines.join('\n')).toContain('/goal resume');
    expect(lines.every((line) => visibleWidth(line) <= 24)).toBe(true);
  });

  /**
   * A parked Goal used to read as plain "Active" here, so a verification that
   * legitimately runs for minutes was indistinguishable from a stuck Goal.
   * Every wait the runtime can publish must be visible, not just verification.
   */
  it.each([
    ['verification', 'Verifying the result'],
    ['questionnaire', 'Waiting for your answer'],
    ['permission', 'Waiting for permission'],
    ['plan', 'Waiting for Plan to finish'],
    ['required_background', 'Waiting for background tasks'],
    ['automation_owner_conflict', 'Waiting for automation'],
    ['dependency_unavailable', 'Waiting for a dependency'],
    ['unknown', 'Waiting for requirements'],
  ] as const)('reports an active Goal parked on %s', (reason, label) => {
    const banner = new TuiGoalBanner({
      animate: false,
      chalk: createTuiChalk({ noColor: true }),
    });
    banner.setGoal({ ...activeGoal, executionWait: { reason, sinceMs: 30 } });

    const output = banner.render(100).join('\n');
    expect(output).toContain(`Goal · ${label}`);
    expect(output).not.toContain('Goal · Active');
    // A wait replaces the status label; it is not a lifecycle state, so the
    // Goal keeps its `active` actions.
    expect(output).toContain('/goal pause');
  });

  it('returns to the plain active label once the wait is cleared', () => {
    const banner = new TuiGoalBanner({
      animate: false,
      chalk: createTuiChalk({ noColor: true }),
    });
    banner.setGoal({
      ...activeGoal,
      executionWait: { reason: 'verification', sinceMs: 30 },
    });
    expect(banner.render(100).join('\n')).toContain('Verifying the result');

    // The runtime omits the field entirely once the wait retires.
    banner.setGoal({ ...activeGoal });
    const output = banner.render(100).join('\n');
    expect(output).toContain('Goal · Active');
    expect(output).not.toContain('Verifying the result');
  });

  /**
   * Waits are an execution detail *inside* `active`. A projection that arrived
   * out of order must never make a paused Goal claim it is still verifying.
   */
  it('ignores a wait carried by a non-active Goal', () => {
    const banner = new TuiGoalBanner({
      animate: false,
      chalk: createTuiChalk({ noColor: true }),
    });
    banner.setGoal({
      ...activeGoal,
      status: 'paused',
      executionWait: { reason: 'verification', sinceMs: 30 },
    });

    const output = banner.render(100).join('\n');
    expect(output).toContain('Goal · Paused');
    expect(output).not.toContain('Verifying the result');
  });

  it('does not keep a completed Goal in the persistent composer banner', () => {
    const banner = new TuiGoalBanner({
      animate: false,
      chalk: createTuiChalk({ noColor: true }),
    });
    banner.setGoal({ ...activeGoal, status: 'complete' });

    expect(banner.render(100)).toEqual([]);
  });

  it('guides a budget-limited Goal to editing without offering resume', () => {
    const banner = new TuiGoalBanner({
      animate: false,
      chalk: createTuiChalk({ noColor: true }),
    });
    banner.setGoal({ ...activeGoal, status: 'budget_limited' });

    const output = banner.render(100).join('\n');
    expect(output).toContain('/goal edit · /goal clear');
    expect(output).not.toContain('/goal resume');
  });

  it('shows a typed usage limitation and its recovery action', () => {
    const banner = new TuiGoalBanner({
      animate: false,
      chalk: createTuiChalk({ noColor: true }),
    });
    banner.setGoal({
      ...activeGoal,
      status: 'usage_limited',
      statusReason: 'usage_limited(provider_quota)',
    });

    const output = banner.render(180).join('\n');
    expect(output).toContain('Goal · Usage limited');
    expect(output).not.toContain('usage_limited(provider_quota)');
    expect(output).toContain('Resume after provider access recovers');
    expect(output).toContain('/goal resume');
    expect(output).not.toContain('Complete');
  });

  it('says a scheduled quota recovery continues by itself, without a time', () => {
    const banner = new TuiGoalBanner({
      animate: false,
      chalk: createTuiChalk({ noColor: true }),
    });
    banner.setGoal({
      ...activeGoal,
      status: 'usage_limited',
      statusReason: 'usage_limited(provider_quota)',
      usageRecoveryScheduled: true,
    });

    const output = banner.render(200).join('\n');
    expect(output).toContain('Goal will continue automatically after the quota resets.');
    expect(output).not.toContain('Resume after provider access recovers');
    expect(output).not.toMatch(/\d{1,2}:\d{2}/u);
  });

  it.each([
    ['met', 'Met'],
    ['impossible', 'Impossible'],
    ['inconclusive', 'Inconclusive'],
  ] as const)('shows the latest %s verifier verdict', (verdict, label) => {
    const banner = new TuiGoalBanner({
      animate: false,
      chalk: createTuiChalk({ noColor: true }),
    });
    banner.setGoal({
      ...activeGoal,
      lastVerification: {
        backend: 'evaluator',
        verdict,
        reason: `${verdict} reason`,
        missing: [],
        notMetStreak: 0,
        at: 1_700_000_000_000,
      },
    });

    const output = banner.render(180).join('\n');
    expect(output).toContain(`Latest verifier: ${label}`);
    expect(output).not.toContain('not-met streak');
    expect(output).not.toContain('missing:');
  });

  it('shows not_met streak and a bounded missing summary on its own fitted line', () => {
    const banner = new TuiGoalBanner({
      animate: false,
      chalk: createTuiChalk({ noColor: true }),
    });
    banner.setGoal({
      ...activeGoal,
      lastVerification: {
        backend: 'evaluator',
        verdict: 'not_met',
        reason: 'Release evidence is incomplete',
        missing: ['smoke\n test', 'release approval', 'artifact checksum'],
        notMetStreak: 2,
        at: 1_700_000_000_000,
      },
    });

    const wide = banner.render(180);
    expect(wide[2]).toContain('Latest verifier: Not met');
    expect(wide[2]).toContain('not-met streak 2');
    expect(wide[2]).toContain('missing: smoke test; release approval +1');
    const narrow = banner.render(24);
    expect(narrow.every((line) => visibleWidth(line) <= 24)).toBe(true);
  });

  it('retains seconds in compact Goal durations beyond one hour', () => {
    expect(formatGoalElapsed(8)).toBe('8s');
    expect(formatGoalElapsed(62)).toBe('1min2s');
    expect(formatGoalElapsed(7_320)).toBe('2h2min0s');
    expect(formatGoalElapsed(7_770)).toBe('2h9min30s');
  });
});

describe('TUI Goal request accounting', () => {
  // S41 ledger: 6 pre-upgrade Turns, 3 work, 1 wrap-up, 1 unconfirmed, usage incomplete.
  const accountedGoal: GlobalThreadGoal = {
    ...activeGoal,
    status: 'paused',
    tokensUsed: 12_300,
    turnsUsed: 6,
    accountingVersion: 2,
    requestsUsed: 5,
    workRequests: 3,
    graceRequests: 1,
    legacyTurns: 6,
    reservedRequests: 0,
    unknownRequests: 1,
    usageIncomplete: true,
  };

  it('shows this Goal requests in the banner and on the completion line instead of turns', () => {
    const lines = render(accountedGoal);

    expect(lines[1]).toBe('12K+ tokens · 5 requests');
    expect(lines.join('\n')).not.toContain('turns');
    expect(formatGoalCompletionReceipt({ ...accountedGoal, status: 'complete' })).toBe(
      '✓ Goal complete · 42s · 12K+ tokens · 5 requests',
    );
  });

  it('says "1 request" for a single request in the banner, summary and completion line', () => {
    const single: GlobalThreadGoal = {
      ...accountedGoal,
      requestsUsed: 1,
      workRequests: 1,
      graceRequests: 0,
      unknownRequests: 0,
    };

    expect(render(single)[1]).toBe('12K+ tokens · 1 request');
    expect(formatGoalSummary(single)).toContain('\n12K+ tokens · 1 request\n');
    expect(formatGoalCompletionReceipt({ ...single, status: 'complete' })).toBe(
      '✓ Goal complete · 42s · 12K+ tokens · 1 request',
    );
  });

  it('lists the request breakdown in the /goal summary', () => {
    const summary = formatGoalSummary(accountedGoal);

    expect(summary.split('\n')).toEqual([
      'Goal · Paused',
      'Objective: Ship TUI Goal support with client-aligned interactions',
      'Time used: 42s',
      '12K+ tokens · 5 requests',
      'Requests: 5 (work 3, wrap-up 1, unconfirmed 1) · 6 turns before upgrade · usage incomplete',
      '/goal resume · /goal edit · /goal clear',
    ]);
  });

  it('always lists work and wrap-up and shows in-flight reservations outside the count', () => {
    const summary = formatGoalSummary({
      ...accountedGoal,
      requestsUsed: 2,
      workRequests: 2,
      graceRequests: 0,
      legacyTurns: 0,
      reservedRequests: 1,
      unknownRequests: 0,
      usageIncomplete: false,
    });

    expect(summary).toContain('\n12K tokens · 2 requests\n');
    expect(summary).toContain('\nRequests: 2 (work 2, wrap-up 0) · 1 in flight\n');
    expect(summary).not.toContain('unconfirmed');
    expect(summary).not.toContain('before upgrade');
    expect(summary).not.toContain('incomplete');
  });

  it('shows only the pre-upgrade Turns for an upgraded Goal with no new requests', () => {
    const goal: GlobalThreadGoal = {
      ...activeGoal,
      status: 'paused',
      turnsUsed: 6,
      accountingVersion: 2,
      requestsUsed: 0,
      legacyTurns: 6,
    };

    expect(render(goal)[1]).toBe('1.2K tokens · 0 requests');
    expect(formatGoalSummary(goal)).toContain('\nRequests: 0 (work 0, wrap-up 0) · 6 turns before upgrade\n');
  });

  it('keeps turns for a Goal without request accounting', () => {
    const cloudGoal: GlobalThreadGoal = { ...activeGoal, status: 'paused', requestsUsed: 9 };

    expect(render(cloudGoal)[1]).toBe('1.2K tokens · 3 turns');
    expect(formatGoalSummary(cloudGoal)).not.toContain('Requests:');
    expect(formatGoalCompletionReceipt({ ...cloudGoal, status: 'complete' })).toBe(
      '✓ Goal complete · 42s · 1.2K tokens · 3 turns',
    );
  });
});

describe('TUI Goal token breakdown', () => {
  // S15 session A: two main-execution requests, the second without usage.
  const meteredGoal: GlobalThreadGoal = {
    ...activeGoal,
    status: 'paused',
    hasKickoffAttachments: false,
    tokensUsed: 32_150,
    turnsUsed: 0,
    accountingVersion: 2,
    requestsUsed: 2,
    workRequests: 2,
    graceRequests: 0,
    legacyTurns: 0,
    reservedRequests: 0,
    unknownRequests: 0,
    usageIncomplete: true,
    tokenUsage: { inputTokens: 100, cacheWriteTokens: 2_000, cacheReadTokens: 30_000, outputTokens: 50 },
  };
  const breakdownLabels = /\b(Input|Cache write|Cache read|Output)\b/u;

  it('lists the four parts on indented lines under the token line of /goal', () => {
    expect(formatGoalSummary(meteredGoal).split('\n')).toEqual([
      'Goal · Paused',
      'Objective: Ship TUI Goal support with client-aligned interactions',
      'Time used: 42s',
      '32K+ tokens · 2 requests',
      '  Input 100',
      '  Cache write 2K',
      '  Cache read 30K',
      '  Output 50',
      'Requests: 2 (work 2, wrap-up 0) · usage incomplete',
      '/goal resume · /goal edit · /goal clear',
    ]);
  });

  it('leaves out a cache write the model route never reported', () => {
    const { cacheWriteTokens: _unreported, ...tokenUsage } = meteredGoal.tokenUsage!;
    const lines = formatGoalSummary({ ...meteredGoal, tokenUsage }).split('\n');
    expect(lines.slice(3, 8)).toEqual([
      '32K+ tokens · 2 requests',
      '  Input 100',
      '  Cache read 30K',
      '  Output 50',
      'Requests: 2 (work 2, wrap-up 0) · usage incomplete',
    ]);
  });

  it('keeps the status banner and completion receipt to the token total', () => {
    const lines = render(meteredGoal);

    expect(lines[1]).toBe('32K+ tokens · 2 requests');
    expect(lines.join('\n')).not.toMatch(breakdownLabels);
    expect(formatGoalCompletionReceipt({ ...meteredGoal, status: 'complete' })).toBe(
      '✓ Goal complete · 42s · 32K+ tokens · 2 requests',
    );
  });

  it('shows no breakdown for a legacy or Cloud Goal', () => {
    const { tokenUsage: _omitted, ...legacyGoal } = meteredGoal;
    const legacySummary = formatGoalSummary(legacyGoal);

    expect(legacySummary.split('\n')).toEqual([
      'Goal · Paused',
      'Objective: Ship TUI Goal support with client-aligned interactions',
      'Time used: 42s',
      '32K+ tokens · 2 requests',
      'Requests: 2 (work 2, wrap-up 0) · usage incomplete',
      '/goal resume · /goal edit · /goal clear',
    ]);
    expect(legacySummary).not.toMatch(breakdownLabels);
    expect(formatGoalSummary({ ...activeGoal, status: 'paused' })).not.toMatch(breakdownLabels);
  });
});

describe('TUI Goal limits', () => {
  // S24 session 1: token 5M, 200 requests and 7200 seconds in force.
  const limitedGoal: GlobalThreadGoal = {
    ...activeGoal,
    hasKickoffAttachments: false,
    tokensUsed: 1_200_000,
    turnsUsed: 0,
    timeUsedSeconds: 725,
    tokenBudget: 5_000_000,
    accountingVersion: 2,
    requestsUsed: 38,
    workRequests: 38,
    graceRequests: 0,
    legacyTurns: 0,
    reservedRequests: 0,
    unknownRequests: 0,
    usageIncomplete: false,
    requestLimit: 200,
    activeSecondsLimit: 7_200,
    effectiveLimits: { tokenLimit: 5_000_000, requestLimit: 200, activeSecondsLimit: 7_200 },
  };

  it.each([
    {
      name: 'shows used / limit for every limit in force on the header and in /goal',
      goal: limitedGoal,
      header: '  ◎ Goal · Active · 12min5s / 2h0min0s active',
      usage: '1.2M / 5M tokens · 38 / 200 requests',
      time: 'Time used: 12min5s / 2h0min0s',
      receipt: '✓ Goal complete · 12min5s / 2h0min0s · 1.2M / 5M tokens · 38 / 200 requests',
    },
    {
      name: 'shows only used amounts when no limit is in force',
      goal: { ...limitedGoal, effectiveLimits: {} },
      header: '  ◎ Goal · Active · 12min5s active',
      usage: '1.2M tokens · 38 requests',
      time: 'Time used: 12min5s',
      receipt: '✓ Goal complete · 12min5s · 1.2M tokens · 38 requests',
    },
  ])('$name', ({ goal, header, usage, time, receipt }) => {
    const lines = render(goal);
    expect(lines[0]).toBe(header);
    expect(lines[1]).toBe(usage);

    const summary = formatGoalSummary(goal).split('\n');
    expect(summary).toContain(time);
    expect(summary).toContain(usage);
    expect(formatGoalCompletionReceipt({ ...goal, status: 'complete' })).toBe(receipt);
  });

  it.each([
    {
      name: 'keeps the incomplete marker on the used part and never says "1 request" under a limit',
      goal: { ...limitedGoal, requestsUsed: 1, usageIncomplete: true },
      usage: '1.2M+ / 5M tokens · 1 / 200 requests',
    },
    {
      name: 'keeps turns without a request limit for a Goal counted in turns',
      goal: {
        ...activeGoal,
        status: 'paused',
        effectiveLimits: { tokenLimit: 50_000, requestLimit: 200 },
      },
      usage: '1.2K / 50K tokens · 3 turns',
    },
  ] satisfies { name: string; goal: GlobalThreadGoal; usage: string }[])(
    '$name',
    ({ goal, usage }) => {
      expect(render(goal)[1]).toBe(usage);
    },
  );

  it('falls back to the token budget alone when the runtime sends no effective limits', () => {
    const {
      effectiveLimits: _effective,
      requestLimit: _request,
      activeSecondsLimit: _seconds,
      ...legacy
    } = limitedGoal;
    const lines = render(legacy);
    expect(lines[0]).toBe('  ◎ Goal · Active · 12min5s active');
    expect(lines[1]).toBe('1.2M / 5M tokens · 38 requests');
    expect(formatGoalSummary({ ...legacy, tokenBudget: null })).toContain(
      '\n1.2M tokens · 38 requests\n',
    );
  });

  it('fits a limited header into a narrow terminal', () => {
    const lines = render(limitedGoal, 30);
    expect(lines[0]).toContain('12min5s');
    expect(lines.every((line) => visibleWidth(line) <= 30)).toBe(true);
  });
});

describe('TUI Goal clock', () => {
  const waiting = { reason: 'required_background', sinceMs: 30 } as const;

  it('does not advance while the Goal waits and resumes from the runtime count afterwards', () => {
    let now = 100_000;
    const banner = new TuiGoalBanner({
      now: () => now,
      animate: false,
      chalk: createTuiChalk({ noColor: true }),
    });
    banner.setGoal(activeGoal);
    now += 3_000;
    expect(banner.render(100)[0]).toContain('45s active');

    // The wait freezes the live count; it does not fall back to the stale runtime value.
    banner.setGoal({ ...activeGoal, executionWait: waiting });
    now += 30_000;
    expect(banner.render(100)[0]).toContain('45s active');

    // The wait ends: the count continues from the runtime value, without the waited time.
    banner.setGoal({ ...activeGoal, timeUsedSeconds: 46 });
    expect(banner.render(100)[0]).toContain('46s active');
    now += 2_000;
    expect(banner.render(100)[0]).toContain('48s active');
  });

  it('does not advance while paused', () => {
    let now = 100_000;
    const banner = new TuiGoalBanner({
      now: () => now,
      animate: false,
      chalk: createTuiChalk({ noColor: true }),
    });
    banner.setGoal(activeGoal);
    banner.setGoal({ ...activeGoal, status: 'paused' });
    now += 30_000;
    expect(banner.render(100)[0]).toContain('42s active');
  });

  it('keeps no render timer while the Goal waits or is paused', () => {
    vi.useFakeTimers();
    try {
      const requestRender = vi.fn();
      const banner = new TuiGoalBanner({ requestRender });
      banner.setGoal({ ...activeGoal, executionWait: waiting });
      requestRender.mockClear();
      vi.advanceTimersByTime(3_000);
      expect(requestRender).not.toHaveBeenCalled();

      banner.setAnimationPaused(true);
      banner.setAnimationPaused(false);
      vi.advanceTimersByTime(3_000);
      expect(requestRender).not.toHaveBeenCalled();

      banner.setGoal({ ...activeGoal, status: 'paused' });
      requestRender.mockClear();
      vi.advanceTimersByTime(3_000);
      expect(requestRender).not.toHaveBeenCalled();

      banner.setGoal(activeGoal);
      requestRender.mockClear();
      vi.advanceTimersByTime(1_000);
      expect(requestRender).toHaveBeenCalledOnce();
      banner.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('TUI background wait details (G2-07)', () => {
  const waitingOn = (names: readonly string[], finishedTaskCount: number): GlobalThreadGoal => ({
    ...activeGoal,
    executionWait: {
      reason: 'required_background',
      sinceMs: 30,
      waitedTasks: names.map((name, index) => ({ taskId: `t${index}`, name, startedAt: 10 })),
      finishedTaskCount,
    },
  });

  it('shows the waited task count, then the task names and done / total on the next line', () => {
    const lines = render(waitingOn(['T1 crawl', 'T2 index', 'T3 report'], 1));

    expect(lines[0]).toContain('Goal · Waiting for 3 background tasks');
    expect(lines[1]).toBe('T1 crawl, T2 index, T3 report · done 1 / total 4');
  });

  it('follows a task ending: one fewer waited, one more done, same total', () => {
    const lines = render(waitingOn(['T2 index', 'T3 report'], 2));

    expect(lines[0]).toContain('Goal · Waiting for 2 background tasks');
    expect(lines[1]).toBe('T2 index, T3 report · done 2 / total 4');
    expect(render(waitingOn(['T3 report'], 3))[0]).toContain('Waiting for 1 background task ');
  });

  it('says the task status is unreadable and lists nothing', () => {
    const lines = render({
      ...activeGoal,
      executionWait: { reason: 'dependency_unavailable', sinceMs: 30, backgroundTasksUnreadable: true },
    });

    expect(lines[0]).toContain('Goal · Unable to read background task status');
    expect(lines.join('\n')).not.toContain('done ');
  });

  it('keeps the legacy wait text and no task line when the runtime sends no details', () => {
    const lines = render({
      ...activeGoal,
      executionWait: { reason: 'required_background', sinceMs: 30 },
    });

    expect(lines[0]).toContain('Goal · Waiting for background tasks');
    expect(lines.join('\n')).not.toContain('done ');
  });

  it('keeps the task line within a narrow terminal', () => {
    const lines = render(waitingOn(['A long background task name', 'Another one'], 0), 30);
    expect(lines.every((line) => visibleWidth(line) <= 30)).toBe(true);
  });

  it('reports the count and task line in the Goal summary', () => {
    const summary = formatGoalSummary(waitingOn(['T1'], 0));
    expect(summary.split('\n').slice(0, 2)).toEqual([
      'Goal · Waiting for 1 background task',
      'T1 · done 0 / total 1',
    ]);
  });
});
