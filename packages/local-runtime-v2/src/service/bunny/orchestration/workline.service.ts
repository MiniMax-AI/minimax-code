import { desc, isNull } from 'drizzle-orm';
import type { BunnyDb } from '../../../infra/db/bunny-store.js';
import { bunnySpaces } from '../../../infra/db/schema/bunny-store.js';
import type {
  SessionSystemOwner,
  SpaceContextWrite,
  SplitSpaceTargetInput,
} from '../../session-system/index.js';
import type { BunnyWorkline, WorklineInput } from '../contracts.js';

type Space = typeof bunnySpaces.$inferSelect;
type Library = SessionSystemOwner['artifactCatalog']['library'];

function workline(space: Space): BunnyWorkline {
  return {
    id: space.id,
    name: space.name,
    goal: space.objective,
    projects: space.projects,
    context: space.context,
    createdAt: space.createdAtMs,
    updatedAt: space.updatedAtMs,
  };
}

/** Active spaces live in the Bunny database only (soft-deleted rows excluded). */
export async function readBunnyWorklines(db: BunnyDb): Promise<BunnyWorkline[]> {
  return db
    .select()
    .from(bunnySpaces)
    .where(isNull(bunnySpaces.deletedAtMs))
    .orderBy(desc(bunnySpaces.createdAtMs), bunnySpaces.id)
    .all()
    .map(workline);
}

/** Bunny and mavis space share the artifact catalog's space owner. */
export class BunnyWorklineService {
  constructor(
    private readonly library: Library,
    private readonly changed: (workline: BunnyWorkline) => void,
  ) {}

  async list(): Promise<BunnyWorkline[]> {
    return this.library.summary().spaces.map(workline);
  }

  directory(id: string): string {
    return this.library.directory(id);
  }

  isActive(id: string): boolean {
    return this.library.isActiveSpace(id);
  }

  activeIds(): string[] {
    return [...this.library.activeSpaceIds()];
  }

  readBriefDigestedSeq(spaceId: string): number | undefined {
    return this.library.readBriefDigestedSeq(spaceId);
  }

  writeBriefDigestedSeq(spaceId: string, seq: number): void {
    this.library.writeBriefDigestedSeq(spaceId, seq);
  }

  deleteBriefDigestedSeq(spaceId: string): void {
    this.library.deleteBriefDigestedSeq(spaceId);
  }

  isDeletedSpaceTask(sessionId: string): boolean {
    return this.library.isDeletedAssignedSession(sessionId);
  }

  deletedSpaceIds(): ReadonlySet<string> {
    return this.library.deletedSpaceIds();
  }

  deletedSpaceTaskIds(deletedSpaces?: ReadonlySet<string>): ReadonlySet<string> {
    return new Set(this.library.deletedAssignedSessionIds(deletedSpaces));
  }

  mayHaveLinkedSpace(sessionId: string): boolean {
    return this.library.hasKnownLinkedSession(sessionId);
  }

  rawSessionSpace(sessionId: string): string | undefined {
    return this.library.rawSessionSpace(sessionId);
  }

  sessionSpace(sessionId: string): string | undefined {
    return this.library.sessionSpace(sessionId);
  }

  sessionSpaces(): ReadonlyMap<string, string> {
    return this.library.spaceLinks();
  }

  async get(id: string) {
    const detail = this.library.getSpace(id);
    const context = this.library.readContext(id);
    const recentLedger = this.library.recentLedger(id, 10);
    return {
      space: workline(detail.space),
      directory: context.directory,
      context: { summary: context.summary, revision: context.revision, source: context.source },
      sessions: detail.sessions,
      recentLedger,
    };
  }

  readContext(id: string) {
    return this.library.readContext(id);
  }

  async writeContext(
    id: string,
    input: {
      readonly revision: string;
      readonly signal?: AbortSignal;
      readonly callerSessionId?: string;
    } & SpaceContextWrite,
  ) {
    const written = await this.library.writeContext({ id, ...input });
    if (written.changed) this.publish(this.library.getSpace(id).space);
    return written;
  }

  async refreshContext(input: {
    readonly id: string;
    readonly revision: string;
    readonly summary: string;
    readonly preserveLockedDecisions: boolean;
    readonly signal?: AbortSignal;
  }) {
    const written = await this.library.refreshContext(input);
    if (written.changed) this.publish(written.space);
    return written;
  }

  async create(input: WorklineInput): Promise<BunnyWorkline> {
    return this.publish(
      (await this.library.saveSpace({ ...input, objective: input.goal }, { actor: 'bunny' })).space,
    );
  }

  async update(id: string, input: Partial<WorklineInput>): Promise<BunnyWorkline> {
    const current = this.library.getSpace(id).space;
    const saved = await this.library.saveSpace(
      {
        ...input,
        id,
        name: input.name ?? current.name,
        objective: input.goal,
      },
      { actor: 'bunny' },
    );
    return this.publish(saved.space);
  }

  async delete(id: string) {
    return this.library.deleteSpace(id, { actor: 'bunny' });
  }

  async merge(input: {
    readonly sourceSpaceIds: readonly string[];
    readonly targetSpaceId: string;
    readonly name?: string;
    readonly goal?: string;
    readonly projects?: string[];
  }) {
    const merged = await this.library.mergeSpaces({ ...input, actor: 'bunny' });
    const published = this.publish(merged.space);
    return { ...merged, space: published };
  }

  async split(input: {
    readonly sourceSpaceId: string;
    readonly targets: readonly SplitSpaceTargetInput[];
    readonly sourceName?: string;
    readonly sourceGoal?: string;
    readonly deleteSource?: boolean;
  }) {
    const split = await this.library.splitSpace({ ...input, actor: 'bunny' });
    const sourceSpace = split.sourceSpace ? this.publish(split.sourceSpace) : undefined;
    const targets = split.targets.map((target) => ({
      ...target,
      space: this.publish(target.space),
    }));
    return {
      sourceSpaceId: split.sourceSpaceId,
      sourceDeleted: split.sourceDeleted,
      ...(sourceSpace ? { sourceSpace } : {}),
      targets,
      ...(split.movedCronIds ? { movedCronIds: split.movedCronIds } : {}),
    };
  }

  async moveTasks(input: {
    readonly targetSpaceId: string;
    readonly sessionIds: readonly string[];
  }) {
    const moved = await this.library.moveTasks({ ...input, actor: 'bunny' });
    if (moved.movedSessionIds.length > 0 && this.library.isActiveSpace(input.targetSpaceId)) {
      this.publish(this.library.getSpace(input.targetSpaceId).space);
    }
    return moved;
  }

  async linkSession(id: string, sessionId: string): Promise<void> {
    await this.library.linkSession({ id, sessionId, actor: 'bunny' });
  }

  async linkOrdinarySession(id: string, sessionId: string) {
    return this.library.linkSession({ id, sessionId, actor: 'bunny' });
  }

  async unlinkOrdinarySession(sessionId: string, spaceId?: string) {
    return this.library.unlinkSession({ sessionId, spaceId, actor: 'bunny' });
  }

  async readLedger(input: {
    readonly spaceId: string;
    readonly limit?: number;
    readonly cursor?: string;
  }) {
    return this.library.readLedger(input);
  }

  ledgerAfterSeq(spaceId: string, afterSeq: number) {
    return this.library.ledgerAfterSeq(spaceId, afterSeq);
  }

  publishIfActive(spaceId: string): void {
    if (!this.library.isActiveSpace(spaceId)) return;
    try {
      this.publish(this.library.getSpace(spaceId).space);
    } catch {
      /* space may have been deleted concurrently */
    }
  }

  private publish(space: Parameters<typeof workline>[0]): BunnyWorkline {
    const value = workline(space);
    try {
      this.changed(value);
    } catch {
      /* durable state already committed */
    }
    return value;
  }
}
