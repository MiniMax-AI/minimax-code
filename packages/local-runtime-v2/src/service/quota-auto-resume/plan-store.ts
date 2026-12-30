import { eq } from 'drizzle-orm';

import type { AppDb } from '../../infra/db/client.js';
import { sessionAutoResume } from '../../infra/db/schema/session-auto-resume.js';
import type { QuotaAutoResumePlan } from './contracts.js';

/** Durable owner of the plan rows; the timers only mirror what is stored here. */
export class QuotaAutoResumePlanStore {
  constructor(private readonly db: AppDb) {}

  list(): readonly QuotaAutoResumePlan[] {
    return this.db.select().from(sessionAutoResume).all().map(toPlan);
  }

  get(sessionId: string): QuotaAutoResumePlan | undefined {
    const row = this.db
      .select()
      .from(sessionAutoResume)
      .where(eq(sessionAutoResume.sessionId, sessionId))
      .get();
    return row ? toPlan(row) : undefined;
  }

  upsert(plan: QuotaAutoResumePlan): void {
    this.db
      .insert(sessionAutoResume)
      .values({
        sessionId: plan.sessionId,
        turnId: plan.turnId,
        resumeAtMs: plan.resumeAtMs,
        interruptedAtMs: plan.interruptedAtMs,
        autoRetryCount: plan.autoRetryCount,
        modelName: plan.modelName,
        updatedAtMs: plan.updatedAtMs,
      })
      .onConflictDoUpdate({
        target: sessionAutoResume.sessionId,
        set: {
          turnId: plan.turnId,
          resumeAtMs: plan.resumeAtMs,
          interruptedAtMs: plan.interruptedAtMs,
          autoRetryCount: plan.autoRetryCount,
          modelName: plan.modelName,
          updatedAtMs: plan.updatedAtMs,
        },
      })
      .run();
  }

  delete(sessionId: string): void {
    this.db.delete(sessionAutoResume).where(eq(sessionAutoResume.sessionId, sessionId)).run();
  }

  deleteAll(): void {
    this.db.delete(sessionAutoResume).run();
  }
}

function toPlan(row: typeof sessionAutoResume.$inferSelect): QuotaAutoResumePlan {
  return {
    sessionId: row.sessionId,
    turnId: row.turnId,
    resumeAtMs: row.resumeAtMs,
    interruptedAtMs: row.interruptedAtMs,
    autoRetryCount: row.autoRetryCount,
    modelName: row.modelName,
    updatedAtMs: row.updatedAtMs,
  };
}
