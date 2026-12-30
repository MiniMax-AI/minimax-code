import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { parseUserMessageId, queueUserMessageId } from '../session-system/index.js';
import { queueItems } from '../../infra/db/schema/queue.js';
import type { AppDb } from '../../infra/db/client.js';
import {
  externalDispatches as requests,
  externalHarnessBindings as bindings,
  externalWaitRounds as rounds,
  submittedDispatch,
  waitableDispatch,
} from '../../infra/db/schema/external-harness.js';

export type Binding = typeof bindings.$inferSelect;
export type Dispatch = typeof requests.$inferSelect;
type Phase = Dispatch['phase'];
export type NewBinding = Pick<
  Binding,
  'pluginId' | 'harnessId' | 'targetRef' | 'driverKind' | 'pinnedDriverVersion' | 'capabilities'
> & { label?: string | null };

export const promptHash = (text: string) => createHash('sha256').update(text).digest('hex');

interface DispatchInput {
  prompt: string;
  files: readonly string[];
  dispatchId?: string;
}

export { canWait } from '../../infra/db/schema/external-harness.js';

// 旧插件可能在天气卡片前留下本次回执。先按历史轮次截取，再过滤，保持原有长度索引不变。
function reportText(row: Pick<Dispatch, 'pluginId' | 'dispatchId' | 'resultText'>) {
  const { resultText, dispatchId, pluginId } = row;
  if (pluginId !== 'grokbot-bridge' || !resultText?.includes(`[mcode:${dispatchId}:`))
    return resultText;
  const receipts = new Set([`[mcode:${dispatchId}:done]`, `[mcode:${dispatchId}:need_input]`]);
  return resultText
    .split(/\r?\n/)
    .filter((line) => !receipts.has(line.trim()))
    .join('\n')
    .trim();
}

function newRequest(
  { sessionId, pluginId }: Pick<Binding, 'sessionId' | 'pluginId'>,
  { prompt, files, dispatchId = randomUUID() }: DispatchInput,
  now: number,
) {
  return {
    sessionId,
    pluginId,
    dispatchId,
    phase: 'pre_submit' as const,
    promptHash: promptHash(prompt),
    attachments: [...files],
    createdAtMs: now,
    updatedAtMs: now,
  };
}

function followUpId(sessionId: string, messageId: string) {
  return promptHash(JSON.stringify([sessionId, messageId]));
}

export class DispatchLedger {
  constructor(
    private readonly db: AppDb,
    private readonly now: () => number,
  ) {}

  bind(sessionId: string, binding: NewBinding, input: DispatchInput) {
    const now = this.now();
    const request = newRequest({ sessionId, pluginId: binding.pluginId }, input, now);
    this.db.transaction((tx) => {
      tx.insert(bindings)
        .values({
          ...binding,
          sessionId,
          createdAtMs: now,
          updatedAtMs: now,
        })
        .run();
      tx.insert(requests).values(request).run();
    });
    return request.dispatchId;
  }

  /** 原连接卡重挂载时从首个派发号定位已交给助手的任务，不能再次创建。 */
  connected(pluginId: string, id: string) {
    return this.db
      .select({ sessionId: requests.sessionId })
      .from(requests)
      .where(and(eq(requests.dispatchId, id), eq(requests.pluginId, pluginId)))
      .get();
  }

  binding(id: string) {
    return this.db.select().from(bindings).where(eq(bindings.sessionId, id)).get();
  }

  hasStarted(sessionId: string) {
    return !!this.db
      .select({ turnId: requests.turnId })
      .from(requests)
      .where(and(eq(requests.sessionId, sessionId), isNotNull(requests.turnId)))
      .limit(1)
      .get();
  }

  // 用户消息在出队时才登记，Bunny 追问在入队时就登记，结果要按实际处理时间取。
  latest(id: string, scope: 'all' | 'submitted' = 'all') {
    return this.db
      .select()
      .from(requests)
      .where(
        and(eq(requests.sessionId, id), scope === 'submitted' ? submittedDispatch() : undefined),
      )
      .orderBy(desc(requests.updatedAtMs), desc(sql`rowid`))
      .limit(1)
      .get();
  }

  get(sessionId: string, id: string) {
    return this.db
      .select()
      .from(requests)
      .where(and(eq(requests.dispatchId, id), eq(requests.sessionId, sessionId)))
      .get();
  }

  followUp(binding: Binding, messageId: string, prompt: string, files: readonly string[]) {
    const dispatchId = followUpId(binding.sessionId, messageId);
    const request = newRequest(binding, { prompt, files, dispatchId }, this.now());
    // 只有确认未接纳的预留可以重领。排队、已发送和结果未知的原单均不能覆盖。
    return this.db
      .insert(requests)
      .values(request)
      .onConflictDoUpdate({
        target: requests.dispatchId,
        set: { ...request, errorCode: null },
        setWhere: and(
          eq(requests.phase, 'failed'),
          eq(requests.errorCode, 'not_admitted'),
          isNull(requests.turnId),
        ),
      })
      .returning()
      .get();
  }

  disableUnsent(pluginId?: string) {
    const now = this.now();
    this.db.transaction((tx) => {
      tx.update(requests)
        .set({ phase: 'failed', errorCode: 'disabled', updatedAtMs: now })
        .where(
          and(
            eq(requests.phase, 'pre_submit'),
            pluginId !== undefined ? eq(requests.pluginId, pluginId) : undefined,
          ),
        )
        .run();
      // 直接追问尚未出队时没有预留。按实际出队身份封存，包含已领取但未投递的消息。
      const queued = tx
        .select({
          sessionId: bindings.sessionId,
          pluginId: bindings.pluginId,
          itemId: queueItems.itemId,
          userMessageId: sql<unknown>`CASE WHEN json_valid(${queueItems.dataJson}) THEN json_extract(${queueItems.dataJson}, '$.userMessageId') END`,
        })
        .from(queueItems)
        .innerJoin(bindings, eq(queueItems.sessionId, bindings.sessionId))
        .where(
          and(eq(queueItems.source, 'api'), pluginId ? eq(bindings.pluginId, pluginId) : undefined),
        )
        .all();
      for (const item of queued) {
        const messageId = queueUserMessageId(item.sessionId, {
          itemId: item.itemId,
          userMessageId: parseUserMessageId(item.userMessageId),
        });
        const dispatchId = followUpId(item.sessionId, messageId);
        tx.insert(requests)
          .values({
            ...newRequest(item, { dispatchId, prompt: '', files: [] }, now),
            phase: 'failed',
            errorCode: 'disabled',
          })
          .onConflictDoNothing()
          .run();
      }
    });
  }

  cancelUnsent(sessionId: string, reason: 'taken_over' | 'cancelled') {
    this.db
      .update(requests)
      .set({ phase: 'cancelled', errorCode: reason, updatedAtMs: this.now() })
      .where(and(eq(requests.sessionId, sessionId), eq(requests.phase, 'pre_submit')))
      .run();
  }

  // 两个 SQLite 连接无法同一事务提交。先在主库抢占，清理排队记录成功后才能调用驱动。
  // 即使崩溃时 Bunny 的 pendingStart 还在，原请求号也无法再次抢占。
  claim(row: Dispatch, turnId: string) {
    return this.db
      .update(requests)
      .set({ phase: 'sending', turnId, attachments: row.attachments, updatedAtMs: this.now() })
      .where(
        and(
          eq(requests.dispatchId, row.dispatchId),
          eq(requests.sessionId, row.sessionId),
          eq(requests.phase, 'pre_submit'),
          isNull(requests.turnId),
        ),
      )
      .returning()
      .get();
  }

  transition(
    id: string,
    from: Phase[],
    phase: Phase,
    fields: Partial<Pick<Dispatch, 'externalRef' | 'resultText' | 'errorCode' | 'turnId'>> = {},
  ) {
    return this.db
      .update(requests)
      .set({ ...fields, phase, updatedAtMs: this.now() })
      .where(and(eq(requests.dispatchId, id), inArray(requests.phase, from)))
      .returning()
      .get();
  }

  // 等待开始前就转移轮次，进程意外退出时仍可按当前 turnId 读到累计答复。
  beginWait(row: Dispatch, turnId: string) {
    const previousTurn = row.turnId;
    if (!previousTurn || !waitableDispatch(row)) return;
    return this.db.transaction((tx) => {
      const saved = tx
        .update(requests)
        .set({ turnId, phase: 'unconfirmed', errorCode: null, updatedAtMs: this.now() })
        .where(
          and(
            eq(requests.dispatchId, row.dispatchId),
            eq(requests.phase, row.phase),
            eq(requests.turnId, previousTurn),
          ),
        )
        .returning()
        .get();
      if (saved && previousTurn !== turnId) {
        tx.insert(rounds)
          .values({
            turnId: previousTurn,
            dispatchId: row.dispatchId,
            resultLength: row.resultText?.length ?? 0,
            phase: row.phase,
            errorCode: row.errorCode,
          })
          .run();
      }
      return saved;
    });
  }

  // 只允许本轮写入。旧轮次保留原来的正文长度，不能读到后来的答复。
  saveWait(
    row: Dispatch,
    turnId: string,
    delta: string,
    result?: { phase: 'completed' | 'unconfirmed' | 'cancelled'; reason?: string },
  ) {
    return this.db
      .update(requests)
      .set({
        phase: result?.phase ?? 'unconfirmed',
        resultText: (row.resultText ?? '') + delta,
        errorCode: result?.reason ?? null,
        updatedAtMs: this.now(),
      })
      .where(
        and(
          eq(requests.dispatchId, row.dispatchId),
          eq(requests.turnId, turnId),
          eq(requests.phase, 'unconfirmed'),
        ),
      )
      .returning({ dispatchId: requests.dispatchId })
      .get();
  }

  thread(id: string, externalThreadId: string) {
    this.db
      .update(bindings)
      .set({ externalThreadId, updatedAtMs: this.now() })
      .where(eq(bindings.sessionId, id))
      .run();
  }

  forTurn(sessionId: string, turnId: string) {
    const current = this.db
      .select()
      .from(requests)
      .where(and(eq(requests.sessionId, sessionId), eq(requests.turnId, turnId)))
      .get();
    if (current) return { ...current, resultText: reportText(current) };
    const historical = this.db
      .select({ pluginId: requests.pluginId, resultText: requests.resultText, round: rounds })
      .from(rounds)
      .innerJoin(requests, eq(requests.dispatchId, rounds.dispatchId))
      .where(and(eq(requests.sessionId, sessionId), eq(rounds.turnId, turnId)))
      .get();
    if (!historical) return;
    const { pluginId, resultText, round } = historical;
    const reply = {
      ...round,
      pluginId,
      resultText: resultText?.slice(0, round.resultLength) ?? null,
    };
    return { ...reply, resultText: reportText(reply) };
  }

  /** 只处理确认由上次进程中断的会话，不能扫掉另一实例正在执行的单。 */
  interrupted(sessionId: string, turnId?: string) {
    // 忙时可能已登记多条尚未发送的追问。按中断的轮次找，不能取最后一次入队的记录。
    const match = turnId ? eq(requests.turnId, turnId) : eq(requests.phase, 'sending');
    const row = this.db
      .select()
      .from(requests)
      .where(and(eq(requests.sessionId, sessionId), match))
      .get();
    if (row?.phase !== 'sending') return row;
    return this.transition(row.dispatchId, ['sending'], 'unknown', {
      errorCode: 'receipt_missing',
    });
  }
}
