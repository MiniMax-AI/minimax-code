import type {
  AppendMemoryDailyReq,
  AppendMemoryDailyResp,
  AppendMemoryReq,
  AppendMemoryResp,
  AppendMemoryTopicReq,
  AppendMemoryTopicResp,
  ArchiveOldMemoryDailyReq,
  ArchiveOldMemoryDailyResp,
  DeleteMemoryDailyReq,
  DeleteMemoryDailyResp,
  DeleteMemoryTopicReq,
  DeleteMemoryTopicResp,
  EditMemoryReq,
  EditMemoryResp,
  EditMemoryTopicReq,
  EditMemoryTopicResp,
  GetMemoryReflectionTsReq,
  GetMemoryReflectionTsResp,
  MarkMemoryReflectedReq,
  MarkMemoryReflectedResp,
  MarkMemoryRemindedReq,
  MarkMemoryRemindedResp,
  MarkMemorySessionReq,
  MarkMemorySessionResp,
  SnapshotForMemoryCleanupReq,
  SnapshotForMemoryCleanupResp,
  TriggerMemoryCleanupReq,
  TriggerMemoryCleanupResp,
  WriteMemoryDailyReq,
  WriteMemoryDailyResp,
  WriteMemoryReq,
  WriteMemoryResp,
  WriteMemorySummaryReq,
  WriteMemorySummaryResp,
  WriteMemoryTopicReq,
  WriteMemoryTopicResp,
} from '@mavis/protocol/local';
import type { ProcessLocalContext } from '@mavis/conversation-contract';

import { LocalAgentContractError } from '../../../infra/legacy-db/agent-contract.js';
import type { AgentReferenceReadScope, AgentReferenceResolver } from '../../agent/index.js';
import { LocalMemoryFacade } from '../files/local-memory-facade.js';
import { AmbiguousAgentMemoryError, isRecord } from './desktop-memory-family.js';
import { LocalMemoryError } from '../files/types.js';

const DEFAULT_AGENT_NAME = 'mavis';
type AgentResolver = Pick<
  AgentReferenceResolver,
  'resolveAgentReadScope' | 'resolveAgentWriteTarget' | 'requireExactAgentKey'
>;

export class DesktopMemoryServiceMutations {
  constructor(
    protected readonly memory: LocalMemoryFacade,
    protected readonly agentResolver?: AgentResolver,
  ) {}

  protected async resolveWriteAgent(req: { agentName?: string }): Promise<string> {
    const requested = req.agentName?.trim() || DEFAULT_AGENT_NAME;
    if (!this.agentResolver) throw agentResolverUnavailable();
    this.assertAgentMemoryScope(await this.agentResolver.resolveAgentReadScope(requested));
    return this.agentResolver.resolveAgentWriteTarget(requested);
  }

  protected async resolveExactAgent(req: { agentName?: string }): Promise<string> {
    const requested = req.agentName?.trim() || DEFAULT_AGENT_NAME;
    if (!this.agentResolver) throw agentResolverUnavailable();
    const scope = await this.agentResolver.resolveAgentReadScope(requested);
    this.assertAgentMemoryScope(scope);
    if (!req.agentName?.trim()) return this.resolveCanonicalResourceAgent(requested, scope);
    // A bare Mavis identifies the canonical view; it is not an assertion that
    // a pre-Session-V2 Mavis directory exists. Explicit agent:main remains an
    // exact resource reference below.
    if (requested.toLowerCase() === DEFAULT_AGENT_NAME) {
      return this.resolveCanonicalResourceAgent(requested, scope);
    }
    return this.agentResolver.requireExactAgentKey(requested);
  }

  protected assertAgentMemoryScope(scope: AgentReferenceReadScope): void {
    const primaryNames = new Set([DEFAULT_AGENT_NAME, 'main']);
    if (
      scope.trustedBuiltin !== true ||
      ![scope.canonicalName, scope.exactOwnerName]
        .filter((name): name is string => Boolean(name))
        .some((name) => primaryNames.has(name))
    ) {
      throw new LocalMemoryError(
        'AGENT_SCOPE_DISABLED',
        'Agent-scoped Memory is available only to the trusted primary Agent.',
      );
    }
  }

  private async resolveCanonicalResourceAgent(
    requested: string,
    scope: AgentReferenceReadScope,
  ): Promise<string> {
    if (!this.agentResolver) throw agentResolverUnavailable();
    // The shared V1 resolver type permits an older scope with no physical
    // owner. Keep that compatibility fallback on the same write resolver;
    // V2 Main-only scopes always provide exactOwnerName=main.
    return scope.exactOwnerName?.trim() || this.agentResolver.resolveAgentWriteTarget(requested);
  }

  appendMemory(_ctx: ProcessLocalContext, req: AppendMemoryReq): Promise<AppendMemoryResp> {
    return this.wrap(async () => {
      const result = await this.memory.appendMemory(await this.resolveWriteAgent(req), req.content);
      return { newSizeBytes: result.sizeBytes };
    });
  }

  writeMemory(_ctx: ProcessLocalContext, req: WriteMemoryReq): Promise<WriteMemoryResp> {
    return this.wrap(async () => {
      const result = isUserMemoryRequest(req)
        ? await this.memory.writeUserMemoryForManagement(req.content)
        : await this.memory.writeMemoryForManagement(
            await this.resolveWriteAgent(req),
            req.content,
          );
      return { newSizeBytes: result.sizeBytes };
    });
  }

  editMemory(_ctx: ProcessLocalContext, req: EditMemoryReq): Promise<EditMemoryResp> {
    return this.wrap(async () => {
      const out = await this.memory.editMemory(
        await this.resolveExactAgent(req),
        req.oldString,
        req.newString,
        req.replaceAll,
      );
      return { replacements: out.replacements, newSizeBytes: out.result.sizeBytes };
    });
  }

  writeMemoryTopic(
    _ctx: ProcessLocalContext,
    req: WriteMemoryTopicReq,
  ): Promise<WriteMemoryTopicResp> {
    return this.wrap(async () => {
      await this.memory.writeTopic(
        await this.resolveWriteAgent(req),
        req.topicName,
        req.description,
        req.content,
      );
      return {};
    });
  }

  deleteMemoryTopic(
    _ctx: ProcessLocalContext,
    req: DeleteMemoryTopicReq,
  ): Promise<DeleteMemoryTopicResp> {
    return this.wrap(async () => ({
      deleted: await this.memory.deleteTopic(await this.resolveExactAgent(req), req.topicName),
    }));
  }

  appendMemoryTopic(
    _ctx: ProcessLocalContext,
    req: AppendMemoryTopicReq,
  ): Promise<AppendMemoryTopicResp> {
    return this.wrap(async () =>
      this.memory.appendTopic(await this.resolveWriteAgent(req), req.topicName, req.content),
    );
  }

  editMemoryTopic(_ctx: ProcessLocalContext, req: EditMemoryTopicReq): Promise<EditMemoryTopicResp> {
    return this.wrap(async () =>
      this.memory.editTopic(await this.resolveExactAgent(req), {
        topicName: req.topicName,
        oldString: req.oldString,
        newString: req.newString,
        replaceAll: req.replaceAll,
      }),
    );
  }

  writeMemoryDaily(
    _ctx: ProcessLocalContext,
    req: WriteMemoryDailyReq,
  ): Promise<WriteMemoryDailyResp> {
    return this.wrap(async () => {
      await this.memory.writeDaily(await this.resolveWriteAgent(req), req.date, req.content);
      return {};
    });
  }

  appendMemoryDaily(
    _ctx: ProcessLocalContext,
    req: AppendMemoryDailyReq,
  ): Promise<AppendMemoryDailyResp> {
    return this.wrap(async () => {
      await this.memory.appendDaily(await this.resolveWriteAgent(req), req.date, req.content);
      return {};
    });
  }

  deleteMemoryDaily(
    _ctx: ProcessLocalContext,
    req: DeleteMemoryDailyReq,
  ): Promise<DeleteMemoryDailyResp> {
    return this.wrap(async () => ({
      deleted: await this.memory.deleteDaily(await this.resolveExactAgent(req), req.date),
    }));
  }

  writeMemorySummary(
    _ctx: ProcessLocalContext,
    req: WriteMemorySummaryReq,
  ): Promise<WriteMemorySummaryResp> {
    return this.wrap(async () => {
      await this.memory.writeMemorySummary(await this.resolveWriteAgent(req), req.content);
      return {};
    });
  }

  snapshotForMemoryCleanup(
    _ctx: ProcessLocalContext,
    req: SnapshotForMemoryCleanupReq,
  ): Promise<SnapshotForMemoryCleanupResp> {
    return this.wrap(async () =>
      this.memory.snapshotForCleanup(await this.resolveExactAgent(req), req.date),
    );
  }

  archiveOldMemoryDaily(
    _ctx: ProcessLocalContext,
    req: ArchiveOldMemoryDailyReq,
  ): Promise<ArchiveOldMemoryDailyResp> {
    return this.wrap(async () => ({
      archivedCount: await this.memory.archiveOldDaily(
        await this.resolveExactAgent(req),
        req.ttlDays,
      ),
    }));
  }

  triggerMemoryCleanup(
    _ctx: ProcessLocalContext,
    req: TriggerMemoryCleanupReq,
  ): Promise<TriggerMemoryCleanupResp> {
    return this.wrap(async () =>
      this.memory.triggerCleanup(await this.resolveExactAgent(req), req.force),
    );
  }

  markMemorySession(
    _ctx: ProcessLocalContext,
    req: MarkMemorySessionReq,
  ): Promise<MarkMemorySessionResp> {
    return this.wrap(async () => {
      await this.memory.markSession(
        req.date,
        req.sessionId,
        await this.resolveExactAgent(req),
        req.wroteMemory,
      );
      return {};
    });
  }

  markMemoryReminded(
    _ctx: ProcessLocalContext,
    req: MarkMemoryRemindedReq,
  ): Promise<MarkMemoryRemindedResp> {
    return this.wrap(async () => {
      await this.memory.markReminded(req.date, req.sessionId);
      return {};
    });
  }

  markMemoryReflected(
    _ctx: ProcessLocalContext,
    req: MarkMemoryReflectedReq,
  ): Promise<MarkMemoryReflectedResp> {
    return this.wrap(async () => {
      await this.memory.markReflected(
        req.date,
        req.sessionId,
        await this.resolveExactAgent(req),
        req.reflectedAt,
      );
      return {};
    });
  }

  getMemoryReflectionTs(
    _ctx: ProcessLocalContext,
    req: GetMemoryReflectionTsReq,
  ): Promise<GetMemoryReflectionTsResp> {
    return this.wrap(async () => ({
      lastReflectedAt: await this.memory.getReflectionTs(req.sessionId),
    }));
  }

  protected async wrap<T extends object>(
    fn: () => Promise<T>,
  ): Promise<T & { baseResp: Record<string, unknown> }> {
    try {
      const result = await fn();
      const existingBaseResp = (result as { baseResp?: unknown }).baseResp;
      return {
        ...result,
        baseResp: {
          status_code: 0,
          status_msg: 'OK',
          ...(isRecord(existingBaseResp) ? existingBaseResp : {}),
        },
      };
    } catch (err) {
      const code = memoryErrorCode(err);
      const message = err instanceof Error ? err.message : String(err);
      return {
        baseResp: {
          status_code: 1,
          status_msg: message,
          code,
          ...(err instanceof AmbiguousAgentMemoryError
            ? { source_agent_names: [...err.sourceNames] }
            : {}),
        },
      } as T & { baseResp: Record<string, unknown> };
    }
  }
}

function memoryErrorCode(err: unknown): string {
  if (err instanceof LocalMemoryError) return err.code;
  if (err instanceof LocalAgentContractError) return err.code;
  return 'LOCAL_MEMORY_ERROR';
}

function isUserMemoryRequest(req: { agentId: number; agentName?: string }): boolean {
  return req.agentId === 0 && !req.agentName?.trim();
}

export function agentResolverUnavailable(): LocalMemoryError {
  return new LocalMemoryError(
    'AGENT_RESOLVER_UNAVAILABLE',
    'Agent resolver is required for agent-scoped memory operations',
  );
}
