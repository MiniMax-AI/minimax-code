import { describe, expect, it } from 'vitest';
import { normalizeTuiRuntimeEvent } from '../../src/runtime/event-normalizer.js';

describe('normalizeTuiRuntimeEvent', () => {
  it('keeps the Runtime silent flag on session.finish only', () => {
    const event = (type: string, silent: unknown) =>
      normalizeTuiRuntimeEvent({
        type,
        timestamp: 1,
        source: 'runtime',
        payload: { sessionId: 'session-1', turnId: 'turn-1', status: 'finished', silent },
      });
    expect(event('session.finish', true)).toMatchObject({ type: 'session.finish', silent: true });
    expect(event('session.finish', 'true')).not.toHaveProperty('silent');
    expect(event('session.start', true)).not.toHaveProperty('silent');
  });

  it('normalizes actionable LLM retry metadata without exposing provider messages', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'session.llm_retry',
        timestamp: 90,
        source: 'runtime',
        payload: {
          schemaVersion: 1,
          sessionId: 'session-1',
          turnId: 'turn-1',
          callId: 'call-1',
          scope: 'agent',
          status: 'waiting',
          retryAttempt: 2,
          maxRetries: 5,
          requestAttempt: 3,
          delayMs: 2_500,
          nextRetryAtMs: 3_000,
          error: { reason: 'rate_limited', code: 50_111, message: 'secret provider detail' },
        },
      }),
    ).toEqual({
      type: 'session.llm_retry',
      timestampMs: 90,
      source: 'runtime',
      sessionId: 'session-1',
      turnId: 'turn-1',
      callId: 'call-1',
      scope: 'agent',
      status: 'waiting',
      retryAttempt: 2,
      maxRetries: 5,
      requestAttempt: 3,
      delayMs: 2_500,
      nextRetryAtMs: 3_000,
      error: { reason: 'rate_limited', code: 50_111 },
    });
  });

  it('rejects a non-object product event payload at the TUI boundary', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'session.llm_retry',
        timestamp: 91,
        source: 'runtime',
        payload: 'invalid',
      }),
    ).toEqual({
      type: 'unknown',
      originalType: 'session.llm_retry',
      timestampMs: 91,
      source: 'runtime',
    });
  });

  it('normalizes queue fields before they reach a product surface', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'session.queue.updated',
        timestamp: 100,
        source: 'runtime',
        payload: {
          session_id: 'session-1',
          item_id: 'queue-1',
          status: 'failed',
          queued_count: 0,
          failed_reason: 'provider unavailable',
        },
      }),
    ).toEqual({
      type: 'session.queue.updated',
      timestampMs: 100,
      source: 'runtime',
      sessionId: 'session-1',
      itemId: 'queue-1',
      status: 'failed',
      queuedCount: 0,
      failedReason: 'provider unavailable',
    });
  });

  it('keeps the request accounting of a Goal update and never derives it from turns', () => {
    const goal = {
      goalId: 'goal-1',
      sessionId: 'session-1',
      objective: 'Ship TUI Goal support',
      status: 'paused',
      createdAt: 100,
      updatedAt: 105,
      tokensUsed: 1200,
      turnsUsed: 6,
      timeUsedSeconds: 42,
      tokenBudget: null,
      statusReason: null,
      hasKickoffAttachments: false,
    };
    const accounted = normalizeTuiRuntimeEvent({
      type: 'thread_goal.updated',
      timestamp: 110,
      source: 'local-runtime',
      payload: {
        goal: {
          ...goal,
          accountingVersion: 2,
          requestsUsed: 5,
          workRequests: 3,
          graceRequests: 1,
          legacyTurns: 6,
          reservedRequests: 0,
          unknownRequests: 1,
          usageIncomplete: true,
        },
      },
    });
    expect(accounted).toMatchObject({
      goal: {
        turnsUsed: 6,
        accountingVersion: 2,
        requestsUsed: 5,
        workRequests: 3,
        graceRequests: 1,
        legacyTurns: 6,
        reservedRequests: 0,
        unknownRequests: 1,
        usageIncomplete: true,
      },
    });

    const legacy = normalizeTuiRuntimeEvent({
      type: 'thread_goal.updated',
      timestamp: 110,
      source: 'local-runtime',
      payload: { goal },
    });
    expect(legacy).toMatchObject({ goal: { turnsUsed: 6 } });
    expect(legacy && 'goal' in legacy ? legacy.goal : undefined).not.toHaveProperty(
      'requestsUsed',
    );
    expect(legacy && 'goal' in legacy ? legacy.goal : undefined).not.toHaveProperty(
      'accountingVersion',
    );
  });

  it('keeps the four-part token breakdown of a Goal update only when it is whole', () => {
    const goal = {
      goalId: 'goal-1',
      sessionId: 'session-1',
      objective: 'Ship TUI Goal support',
      status: 'paused',
      createdAt: 100,
      updatedAt: 105,
      tokensUsed: 32150,
      turnsUsed: 0,
      timeUsedSeconds: 42,
      tokenBudget: null,
      statusReason: null,
      hasKickoffAttachments: false,
      accountingVersion: 2,
      requestsUsed: 2,
    };
    const goalOf = (tokenUsage: unknown) => {
      const event = normalizeTuiRuntimeEvent({
        type: 'thread_goal.updated',
        timestamp: 110,
        source: 'local-runtime',
        payload: { goal: tokenUsage === undefined ? goal : { ...goal, tokenUsage } },
      });
      return event && 'goal' in event ? event.goal : undefined;
    };

    expect(
      goalOf({
        inputTokens: 100,
        cacheWriteTokens: 2000,
        cacheReadTokens: 30000,
        outputTokens: 50,
        costUsd: 1,
      }),
    ).toMatchObject({
      tokensUsed: 32150,
      tokenUsage: { inputTokens: 100, cacheWriteTokens: 2000, cacheReadTokens: 30000, outputTokens: 50 },
    });
    expect(
      goalOf({ inputTokens: 100, cacheWriteTokens: 2000, cacheReadTokens: 30000, outputTokens: 50, costUsd: 1 })
        ?.tokenUsage,
    ).not.toHaveProperty('costUsd');

    // A cache write the model route never reported is the one part that may be absent.
    expect(goalOf({ inputTokens: 9037, cacheReadTokens: 131, outputTokens: 2 })?.tokenUsage).toEqual({
      inputTokens: 9037,
      cacheReadTokens: 131,
      outputTokens: 2,
    });

    // Legacy and Cloud Goals carry no breakdown; a partial one is not shown.
    expect(goalOf(undefined)).not.toHaveProperty('tokenUsage');
    expect(goalOf(null)).not.toHaveProperty('tokenUsage');
    expect(goalOf({ inputTokens: 100, outputTokens: 50 })).not.toHaveProperty('tokenUsage');
    expect(
      goalOf({ inputTokens: 100, cacheWriteTokens: '2000', cacheReadTokens: 30000, outputTokens: 50 }),
    ).not.toHaveProperty('tokenUsage');
    expect(
      goalOf({ inputTokens: -1, cacheWriteTokens: 2000, cacheReadTokens: 30000, outputTokens: 50 }),
    ).not.toHaveProperty('tokenUsage');
  });

  it('keeps the own and effective limits of a Goal update, dropping malformed values', () => {
    const goal = {
      goalId: 'goal-1',
      sessionId: 'session-1',
      objective: 'Ship TUI Goal support',
      status: 'active',
      createdAt: 100,
      updatedAt: 105,
      tokensUsed: 1200,
      turnsUsed: 0,
      timeUsedSeconds: 42,
      tokenBudget: 5_000_000,
      statusReason: null,
      hasKickoffAttachments: false,
    };
    const goalOf = (limits: Record<string, unknown>) => {
      const event = normalizeTuiRuntimeEvent({
        type: 'thread_goal.updated',
        timestamp: 110,
        source: 'local-runtime',
        payload: { goal: { ...goal, ...limits } },
      });
      return event && 'goal' in event ? event.goal : undefined;
    };

    expect(
      goalOf({
        requestLimit: 200,
        activeSecondsLimit: 7200,
        effectiveLimits: { tokenLimit: 5_000_000, requestLimit: 200, activeSecondsLimit: 7200 },
      }),
    ).toMatchObject({
      requestLimit: 200,
      activeSecondsLimit: 7200,
      effectiveLimits: { tokenLimit: 5_000_000, requestLimit: 200, activeSecondsLimit: 7200 },
    });

    // An unlimited dimension has no member; a malformed value is dropped, not guessed.
    const malformed = goalOf({
      requestLimit: -1,
      activeSecondsLimit: '7200',
      effectiveLimits: { tokenLimit: 1.5, requestLimit: 200, activeSecondsLimit: null },
    });
    expect(malformed).not.toHaveProperty('requestLimit');
    expect(malformed).not.toHaveProperty('activeSecondsLimit');
    expect(malformed?.effectiveLimits).toEqual({ requestLimit: 200 });

    // An older runtime sends no limits at all.
    const legacy = goalOf({});
    expect(legacy).not.toHaveProperty('effectiveLimits');
    expect(legacy).not.toHaveProperty('requestLimit');
    expect(goalOf({ effectiveLimits: null })).not.toHaveProperty('effectiveLimits');
  });

  it('keeps the scheduled quota recovery of a Goal update and nothing else about it', () => {
    const goal = {
      goalId: 'goal-1',
      sessionId: 'session-1',
      objective: 'Ship TUI Goal support',
      status: 'usage_limited',
      createdAt: 100,
      updatedAt: 105,
      tokensUsed: 1200,
      turnsUsed: 6,
      timeUsedSeconds: 42,
      tokenBudget: null,
      statusReason: 'usage_limited(provider_quota)',
      hasKickoffAttachments: false,
    };
    const scheduled = normalizeTuiRuntimeEvent({
      type: 'thread_goal.updated',
      timestamp: 110,
      source: 'local-runtime',
      payload: { goal: { ...goal, usageRecoveryScheduled: true, usageRecoveryAtMs: 999 } },
    });
    expect(scheduled).toMatchObject({ goal: { usageRecoveryScheduled: true } });
    expect(scheduled && 'goal' in scheduled ? scheduled.goal : undefined).not.toHaveProperty(
      'usageRecoveryAtMs',
    );

    const unscheduled = normalizeTuiRuntimeEvent({
      type: 'thread_goal.updated',
      timestamp: 110,
      source: 'local-runtime',
      payload: { goal: { ...goal, usageRecoveryScheduled: 'yes' } },
    });
    expect(unscheduled && 'goal' in unscheduled ? unscheduled.goal : undefined).not.toHaveProperty(
      'usageRecoveryScheduled',
    );
  });

  it.each(['paused(verifier_unavailable)', 'paused(questionnaire_failed)'])('normalizes Goal updates and clears with %s', (statusReason) => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'thread_goal.updated',
        timestamp: 110,
        source: 'local-runtime',
        payload: {
          goal: {
            goalId: 'goal-1',
            sessionId: 'session-1',
            objective: 'Ship TUI Goal support',
            status: 'active',
            createdAt: 100,
            updatedAt: 105,
            tokensUsed: 1200,
            turnsUsed: 3,
            timeUsedSeconds: 42,
            tokenBudget: null,
            statusReason,
            lastVerification: {
              backend: 'evaluator',
              verdict: 'not_met',
              reason: 'Focused evidence is missing.',
              missing: ['focused tests'],
              notMetStreak: 2,
              at: 104,
            },
            hasKickoffAttachments: true,
          },
        },
      }),
    ).toEqual({
      type: 'thread_goal.updated',
      timestampMs: 110,
      source: 'local-runtime',
      sessionId: 'session-1',
      goal: {
        goalId: 'goal-1',
        sessionId: 'session-1',
        objective: 'Ship TUI Goal support',
        status: 'active',
        createdAt: 100,
        updatedAt: 105,
        tokensUsed: 1200,
        turnsUsed: 3,
        timeUsedSeconds: 42,
        tokenBudget: null,
        statusReason,
        lastVerification: {
          backend: 'evaluator',
          verdict: 'not_met',
          reason: 'Focused evidence is missing.',
          missing: ['focused tests'],
          notMetStreak: 2,
          at: 104,
        },
        hasKickoffAttachments: true,
      },
    });

    expect(
      normalizeTuiRuntimeEvent({
        type: 'thread_goal.cleared',
        timestamp: 111,
        source: 'local-runtime',
        payload: { sessionId: 'session-1', goalId: 'goal-1' },
      }),
    ).toEqual({
      type: 'thread_goal.cleared',
      timestampMs: 111,
      source: 'local-runtime',
      sessionId: 'session-1',
      goalId: 'goal-1',
    });
  });

  it('normalizes MCP authorization updates and Turn discovery requirements', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'mcp.auth_updated',
        timestamp: 120,
        source: 'local-runtime',
        payload: {
          target: {
            kind: 'plugin',
            serverName: 'linear',
            pluginName: 'linear',
            pluginMarketplace: 'official',
            pluginSource: 'OFFICIAL',
          },
          authState: 'authorized',
          attemptId: 'attempt-1',
          attemptOutcome: 'failed',
          errorCode: 'MCP_OAUTH_ACCESS_DENIED',
        },
      }),
    ).toEqual({
      type: 'mcp.auth_updated',
      timestampMs: 120,
      source: 'local-runtime',
      target: {
        kind: 'plugin',
        serverName: 'linear',
        pluginName: 'linear',
        pluginMarketplace: 'official',
        pluginSource: 'OFFICIAL',
      },
      authState: 'authorized',
      attemptId: 'attempt-1',
      attemptOutcome: 'failed',
      errorCode: 'MCP_OAUTH_ACCESS_DENIED',
    });
    expect(
      normalizeTuiRuntimeEvent({
        type: 'mcp.auth_updated',
        timestamp: 124,
        source: 'local-runtime',
        payload: {
          target: { kind: 'user', serverName: 'corp' },
          authState: 'needs_auth',
          attemptId: 'attempt-2',
          attemptOutcome: 'future_outcome',
        },
      }),
    ).toEqual({
      type: 'mcp.auth_updated',
      timestampMs: 124,
      source: 'local-runtime',
      target: { kind: 'user', serverName: 'corp' },
      authState: 'needs_auth',
      attemptId: 'attempt-2',
    });

    expect(
      normalizeTuiRuntimeEvent({
        type: 'mcp.auth_required',
        timestamp: 121,
        source: 'local-runtime',
        payload: {
          target: { kind: 'user', serverName: 'corp' },
          reason: 'reauth_required',
          sessionId: 'session-1',
          turnId: 'turn-1',
        },
      }),
    ).toEqual({
      type: 'mcp.auth_required',
      timestampMs: 121,
      source: 'local-runtime',
      sessionId: 'session-1',
      turnId: 'turn-1',
      target: { kind: 'user', serverName: 'corp' },
      reason: 'reauth_required',
    });
  });

  it('fails closed for malformed MCP authorization events', () => {
    for (const payload of [
      { target: { kind: 'user', serverName: 'corp' }, authState: 'future_state' },
      { target: { kind: 'other', serverName: 'corp' }, authState: 'authorized' },
      { target: { kind: 'user' }, authState: 'authorized' },
    ]) {
      expect(
        normalizeTuiRuntimeEvent({ type: 'mcp.auth_updated', timestamp: 122, source: 'local-runtime', payload }),
      ).toMatchObject({ type: 'unknown', originalType: 'mcp.auth_updated' });
    }
    expect(
      normalizeTuiRuntimeEvent({
        type: 'mcp.auth_required',
        timestamp: 123,
        source: 'local-runtime',
        payload: { target: { kind: 'user', serverName: 'corp' }, reason: 'other' },
      }),
    ).toMatchObject({ type: 'unknown', originalType: 'mcp.auth_required' });
  });

  it('fails closed for unknown Goal status and reason values', () => {
    const event = normalizeTuiRuntimeEvent({
      type: 'thread_goal.updated',
      timestamp: 112,
      source: 'local-runtime',
      payload: {
        goal: {
          goalId: 'goal-1',
          sessionId: 'session-1',
          objective: 'Stay safe on future contract values',
          status: 'future_status',
          createdAt: 100,
          updatedAt: 105,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          tokenBudget: null,
          statusReason: 'future(reason)',
          hasKickoffAttachments: false,
        },
      },
    });

    expect(event).toMatchObject({
      type: 'thread_goal.updated',
      goal: {
        status: 'paused',
        statusReason: null,
      },
    });
  });

  it('normalizes a typed Goal execution wait while older events remain compatible', () => {
    const event = normalizeTuiRuntimeEvent({
      type: 'thread_goal.updated',
      timestamp: 113,
      source: 'local-runtime',
      payload: {
        goal: {
          goalId: 'goal-1',
          sessionId: 'session-1',
          objective: 'Wait for the required task',
          status: 'active',
          createdAt: 100,
          updatedAt: 105,
          tokensUsed: 0,
          timeUsedSeconds: 4,
          tokenBudget: null,
          execution_wait: {
            wait_reason: 'required_background',
            wait_since: 106,
          },
          hasKickoffAttachments: false,
        },
      },
    });

    expect(event).toMatchObject({
      type: 'thread_goal.updated',
      goal: {
        executionWait: { reason: 'required_background', sinceMs: 106 },
      },
    });
  });

  it('keeps the background wait details of a waiting Goal (G2-07)', () => {
    const event = normalizeTuiRuntimeEvent({
      type: 'thread_goal.updated',
      timestamp: 113,
      source: 'local-runtime',
      payload: {
        goal: {
          goalId: 'goal-1',
          sessionId: 'session-1',
          objective: 'Wait for the required task',
          status: 'active',
          createdAt: 100,
          updatedAt: 105,
          tokensUsed: 0,
          timeUsedSeconds: 4,
          tokenBudget: null,
          executionWait: {
            reason: 'required_background',
            sinceMs: 106,
            waitedTasks: [
              { taskId: 't1', name: 'Crawl', startedAt: 101 },
              { taskId: 't2', name: 7 },
            ],
            finishedTaskCount: 2,
          },
          hasKickoffAttachments: false,
        },
      },
    });

    expect(event).toMatchObject({
      type: 'thread_goal.updated',
      goal: {
        executionWait: {
          reason: 'required_background',
          sinceMs: 106,
          waitedTasks: [{ taskId: 't1', name: 'Crawl', startedAt: 101 }],
          finishedTaskCount: 2,
        },
      },
    });
  });

  it('keeps the unreadable background task flag (G2-07)', () => {
    const event = normalizeTuiRuntimeEvent({
      type: 'thread_goal.updated',
      timestamp: 113,
      source: 'local-runtime',
      payload: {
        goal: {
          goalId: 'goal-1',
          sessionId: 'session-1',
          objective: 'Wait for the required task',
          status: 'active',
          createdAt: 100,
          updatedAt: 105,
          tokensUsed: 0,
          timeUsedSeconds: 4,
          tokenBudget: null,
          executionWait: {
            reason: 'dependency_unavailable',
            sinceMs: 106,
            backgroundTasksUnreadable: true,
          },
          hasKickoffAttachments: false,
        },
      },
    });

    expect(event).toMatchObject({
      goal: {
        executionWait: {
          reason: 'dependency_unavailable',
          sinceMs: 106,
          backgroundTasksUnreadable: true,
        },
      },
    });
  });

  it('normalizes the verification wait a long verifier dispatch publishes', () => {
    const event = normalizeTuiRuntimeEvent({
      type: 'thread_goal.updated',
      timestamp: 113,
      source: 'local-runtime',
      payload: {
        goal: {
          goalId: 'goal-1',
          sessionId: 'session-1',
          objective: 'Prove the release is ready',
          status: 'active',
          createdAt: 100,
          updatedAt: 105,
          tokensUsed: 0,
          timeUsedSeconds: 4,
          tokenBudget: null,
          executionWait: { reason: 'verification', sinceMs: 106 },
          hasKickoffAttachments: false,
        },
      },
    });

    expect(event).toMatchObject({
      type: 'thread_goal.updated',
      goal: { executionWait: { reason: 'verification', sinceMs: 106 } },
    });
  });

  it('preserves the Runtime V2 admission rejection reason for queue recovery UI', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'session.queue.updated',
        timestamp: 100,
        source: 'runtime-v2',
        payload: {
          sessionId: 'session-1',
          itemId: 'queue-rejected',
          status: 'admission-rejected',
          reason: 'admission-rejected',
          admissionReason: 'ingress-conflict',
        },
      }),
    ).toEqual({
      type: 'session.queue.updated',
      timestampMs: 100,
      source: 'runtime-v2',
      sessionId: 'session-1',
      itemId: 'queue-rejected',
      status: 'admission-rejected',
      reason: 'admission-rejected',
      admissionReason: 'ingress-conflict',
    });
  });

  it('preserves a Runtime Turn failure reason for product presentation', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'session.error',
        timestamp: 101,
        source: 'runtime',
        payload: {
          sessionId: 'session-1',
          turnId: 'turn-1',
          error: 'provider unavailable',
          errorCode: 429,
          errorSource: 'byok_upstream',
          errorDetail: 'upstream socket closed',
          errorProviderId: 'custom-provider',
        },
      }),
    ).toMatchObject({
      type: 'session.error',
      sessionId: 'session-1',
      turnId: 'turn-1',
      error: 'provider unavailable',
      errorCode: 429,
      errorSource: 'byok_upstream',
      errorDetail: 'upstream socket closed',
      errorProviderId: 'custom-provider',
    });
  });

  it('preserves task child identity and delegated lifecycle correlation', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'session.created',
        timestamp: 102,
        source: 'runtime',
        payload: {
          sessionId: 'session-child',
          agentName: 'verifier',
          sessionType: 'branch',
          sessionKind: 'task',
          visibility: 'hidden',
          parentSessionId: 'session-root',
          title: 'Review recent changes',
        },
      }),
    ).toMatchObject({
      type: 'session.created',
      sessionId: 'session-child',
      agentName: 'verifier',
      sessionType: 'branch',
      sessionKind: 'task',
      visibility: 'hidden',
      parentSessionId: 'session-root',
    });
    expect(
      normalizeTuiRuntimeEvent({
        type: 'session.start',
        timestamp: 103,
        source: 'runtime',
        payload: {
          sessionId: 'session-child',
          turnId: 'turn-child',
          taskId: 'task-1',
          source: 'subagent-headless-turn',
        },
      }),
    ).toMatchObject({
      type: 'session.start',
      sessionId: 'session-child',
      taskId: 'task-1',
      runSource: 'subagent-headless-turn',
    });
  });

  it('keeps the Goal of a Goal Turn start', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'session.start',
        timestamp: 104,
        source: 'runtime',
        payload: { sessionId: 'session-1', turnId: 'turn-goal', goalId: 'goal-1' },
      }),
    ).toMatchObject({ type: 'session.start', turnId: 'turn-goal', goalId: 'goal-1' });
  });

  it('validates questionnaire payloads at the Runtime boundary', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'questionnaire.ask',
        timestamp: 101,
        source: 'runtime',
        payload: {
          sessionId: 'session-1',
          request: {
            schemaVersion: 2,
            id: 'question-1',
            mode: 'plan',
            modePayload: {
              planReview: {
                markdown: '# Frozen plan',
                path: '/history/session-1/artifacts/plan.md',
              },
            },
            tool: { messageId: 'message-1', callId: 'call-1' },
            presentation: {
              replaceComposer: true,
              showProgress: true,
              allowBackNavigation: true,
            },
            steps: [
              {
                id: 'step-1',
                question: 'Proceed?',
                selectionMode: 'single',
                allowOther: true,
                otherPlaceholder: 'Others...',
                required: true,
                image: { src: 'data:image/png;base64,step', alt: 'Step image' },
                options: [
                  {
                    id: 'yes',
                    label: 'Yes',
                    image: { src: 'data:image/png;base64,option', caption: 'Option image' },
                  },
                ],
              },
            ],
          },
        },
      }),
    ).toMatchObject({
      type: 'questionnaire.ask',
      sessionId: 'session-1',
      request: {
        id: 'question-1',
        mode: 'plan',
        modePayload: {
          planReview: {
            markdown: '# Frozen plan',
            path: '/history/session-1/artifacts/plan.md',
          },
        },
        tool: { messageId: 'message-1', callId: 'call-1' },
        steps: [
          expect.objectContaining({
            id: 'step-1',
            question: 'Proceed?',
            selectionMode: 'single',
            image: { src: 'data:image/png;base64,step', alt: 'Step image' },
            options: [
              expect.objectContaining({
                id: 'yes',
                label: 'Yes',
                image: { src: 'data:image/png;base64,option', caption: 'Option image' },
              }),
            ],
          }),
        ],
      },
    });
  });

  it('preserves Goal purpose and defaults a missing mode to questionnaire', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'questionnaire.ask',
        timestamp: 102,
        source: 'runtime',
        payload: {
          sessionId: 'session-goal',
          request: {
            schemaVersion: 2,
            id: 'question-goal',
            purpose: 1,
            expiresAt: 1_700_000_300_000,
            presentation: {
              replaceComposer: true,
              showProgress: true,
              allowBackNavigation: true,
            },
            steps: [
              {
                id: 'direction',
                question: 'Which direction?',
                selectionMode: 'single',
                options: [
                  { id: 'safe', label: 'Safe' },
                  { id: 'fast', label: 'Fast', recommended: true },
                ],
              },
            ],
          },
        },
      }),
    ).toMatchObject({
      type: 'questionnaire.ask',
      request: {
        id: 'question-goal',
        purpose: 'goal',
        mode: 'questionnaire',
        expiresAt: 1_700_000_300_000,
        steps: [
          {
            options: [
              { id: 'safe', label: 'Safe' },
              { id: 'fast', label: 'Fast', recommended: true },
            ],
          },
        ],
      },
    });
  });

  it('fails closed for an unknown Questionnaire purpose', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'questionnaire.ask',
        timestamp: 103,
        source: 'runtime',
        payload: {
          sessionId: 'session-1',
          request: {
            schemaVersion: 2,
            id: 'question-unknown-purpose',
            purpose: 99,
            presentation: {
              replaceComposer: true,
              showProgress: true,
              allowBackNavigation: true,
            },
            steps: [],
          },
        },
      }),
    ).toMatchObject({ type: 'unknown', originalType: 'questionnaire.ask' });
  });

  it.each([
    { label: 'legacy schema', patch: { schemaVersion: 1 } },
    { label: 'missing presentation', patch: { presentation: undefined } },
    {
      label: 'partial presentation',
      patch: {
        presentation: {
          replaceComposer: true,
          showProgress: false,
          allowBackNavigation: true,
        },
      },
    },
  ])('rejects a Plan request with $label', ({ patch }) => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'questionnaire.ask',
        timestamp: 101,
        source: 'runtime',
        payload: {
          sessionId: 'session-1',
          request: {
            schemaVersion: 2,
            id: 'plan-strict-envelope',
            mode: 'plan',
            presentation: {
              replaceComposer: true,
              showProgress: true,
              allowBackNavigation: true,
            },
            steps: [
              {
                id: 'plan-enter',
                question: 'Enter Plan Mode?',
                selectionMode: 'single',
                options: [
                  { id: 'confirm', label: 'Confirm' },
                  { id: 'decline', label: 'Decline' },
                ],
                allowOther: true,
                otherPlaceholder: 'Others...',
                required: true,
              },
            ],
            ...patch,
          },
        },
      }),
    ).toMatchObject({ type: 'unknown', originalType: 'questionnaire.ask' });
  });

  it.each([
    {
      label: 'legacy top-level Plan review',
      request: {
        id: 'legacy-plan',
        mode: 'plan',
        planReview: { markdown: '# Plan', path: '/plan.md' },
        steps: [],
      },
    },
    {
      label: 'Plan payload on a generic questionnaire',
      request: {
        id: 'wrong-mode',
        mode: 'questionnaire',
        modePayload: { planReview: { markdown: '# Plan', path: '/plan.md' } },
        steps: [],
      },
    },
    {
      label: 'empty frozen Markdown',
      request: {
        id: 'empty-markdown',
        mode: 'plan',
        modePayload: { planReview: { markdown: '   ', path: '/plan.md' } },
        steps: [],
      },
    },
    {
      label: 'empty canonical path',
      request: {
        id: 'empty-path',
        mode: 'plan',
        modePayload: { planReview: { markdown: '# Plan', path: '   ' } },
        steps: [],
      },
    },
  ])('fails closed for $label', ({ request }) => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'questionnaire.ask',
        timestamp: 101,
        source: 'runtime',
        payload: { sessionId: 'session-1', request },
      }),
    ).toMatchObject({ type: 'unknown', originalType: 'questionnaire.ask' });
  });

  it('fails closed to an unknown product event for malformed interactions', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'permission.ask',
        timestamp: 102,
        source: 'runtime',
        payload: { sessionId: 'session-1' },
      }),
    ).toEqual({
      type: 'unknown',
      originalType: 'permission.ask',
      timestampMs: 102,
      source: 'runtime',
      sessionId: 'session-1',
    });
  });

  it('preserves the authoritative permission decision for product presentation', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'permission.resolved',
        timestamp: 103,
        source: 'runtime',
        payload: {
          session_id: 'session-1',
          request_id: 'permission-1',
          decision: 'allowAlways',
        },
      }),
    ).toEqual({
      type: 'permission.resolved',
      timestampMs: 103,
      source: 'runtime',
      sessionId: 'session-1',
      requestId: 'permission-1',
      decision: 'allowAlways',
    });
  });

  it('preserves the Runtime permission timestamp used for transcript ordering', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'permission.ask',
        timestamp: 500,
        source: 'runtime',
        payload: {
          sessionId: 'session-1',
          requestId: 'permission-ordered',
          toolName: 'edit',
          toolInput: JSON.stringify({
            path: 'src/greeting.ts',
            edits: [{ oldText: 'old', newText: 'new' }],
          }),
          createdAt: 123,
        },
      }),
    ).toMatchObject({
      type: 'permission.ask',
      request: {
        requestId: 'permission-ordered',
        createdAt: 123,
        structuredPreview: {
          schemaVersion: 1,
          state: 'proposed',
          blocks: [expect.objectContaining({ kind: 'diff', path: 'src/greeting.ts' })],
        },
      },
    });
  });

  it.each([
    [
      'content.retry.exceeded',
      { sessionId: 'session-1', variant: 'content', lastUserMsgId: 'message-user' },
      { variant: 'content', lastUserMsgId: 'message-user' },
    ],
    ['message.rewind', { sessionId: 'session-1', contextReset: true }, { contextReset: true }],
    [
      'session.compaction.completed',
      {
        sessionId: 'session-1',
        compactionId: 'compact-1',
        messagesBefore: 10,
        messagesAfter: 3,
        tokensBefore: 1_000,
        tokensAfter: 300,
        tokenUsage: {
          inputTokens: 1_000,
          outputTokens: 300,
          cacheReadTokens: 20,
          cacheWriteTokens: 5,
          totalTokens: 1_325,
          incomplete: true,
        },
      },
      {
        compactionId: 'compact-1',
        messagesBefore: 10,
        messagesAfter: 3,
        tokensBefore: 1_000,
        tokensAfter: 300,
        tokenUsage: {
          inputTokens: 1_000,
          outputTokens: 300,
          cacheReadTokens: 20,
          cacheWriteTokens: 5,
          totalTokens: 1_325,
          incomplete: true,
        },
      },
    ],
    [
      'session.title_updated',
      { sessionId: 'session-1', title: 'Renamed elsewhere' },
      { title: 'Renamed elsewhere' },
    ],
  ] as const)('normalizes the %s owner event', (type, payload, expected) => {
    expect(
      normalizeTuiRuntimeEvent({
        type,
        timestamp: 600,
        source: 'runtime',
        payload,
      }),
    ).toMatchObject({ type, sessionId: 'session-1', ...expected });
  });

  it('preserves content-review authentication failures for an actionable warning', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'content.retry.exceeded',
        timestamp: 650,
        source: 'runtime',
        payload: { sessionId: 'session-1', variant: 'auth' },
      }),
    ).toMatchObject({
      type: 'content.retry.exceeded',
      sessionId: 'session-1',
      variant: 'auth',
    });
  });

  it('keeps the withdrawn-reply variant and its Turn', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'content.retry.exceeded',
        timestamp: 660,
        source: 'runtime',
        payload: { sessionId: 'session-1', turnId: 'turn-1', variant: 'reply' },
      }),
    ).toMatchObject({
      type: 'content.retry.exceeded',
      sessionId: 'session-1',
      turnId: 'turn-1',
      variant: 'reply',
    });
  });

  it('normalizes Session rotation without inventing an active Session id', () => {
    expect(
      normalizeTuiRuntimeEvent({
        type: 'rotation.completed',
        timestamp: 700,
        source: 'runtime',
        payload: {
          agentName: 'mavis',
          oldSessionId: 'session-old',
          newSessionId: 'session-new',
          reason: 'context-limit',
        },
      }),
    ).toEqual({
      type: 'rotation.completed',
      timestampMs: 700,
      source: 'runtime',
      agentName: 'mavis',
      oldSessionId: 'session-old',
      newSessionId: 'session-new',
      reason: 'context-limit',
    });
  });
});
