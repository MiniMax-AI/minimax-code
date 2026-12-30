import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  GenUiPublishRecord,
  GenUiWidgetStateRecord,
  GenUiWidgetStoreOptions,
} from './contracts.js';

/**
 * 新版 GenUI 的宿主存储（方案第 11、14 节）：按会话一个 JSON 文件，存每个 widget 的交互状态和
 * 最近一次发布记录。写入用“临时文件 + rename”原子替换，同一会话的写入串行，落盘成功才返回。
 * 只有本机 Runtime 写这个目录，所以进程内串行就够，不需要跨进程锁。
 */

const GEN_UI_MAX_STATE_BYTES = 16 * 1024;
const GEN_UI_MAX_WIDGETS_PER_SESSION = 100;
const MAX_WIDGET_ID_CHARS = 256;
/** 点“发布”到部署完成之间的有效期；过期的发布意图不再写记录。 */
const PUBLISH_INTENT_TTL_MS = 2 * 60 * 60_000;

interface WidgetEntry {
  state?: GenUiWidgetStateRecord;
  publish?: GenUiPublishRecord;
  /** 最近一次已随用户消息进入模型上下文的 modelContentJson，用于按卡片独立判脏。 */
  lastSentModelContentJson?: string;
}

interface PublishIntent {
  readonly widgetId: string;
  readonly contentSha256?: string;
  readonly at: number;
}

interface SessionFile {
  version: 1;
  widgets: Record<string, WidgetEntry>;
  publishIntent?: PublishIntent;
  publishIntents?: Record<string, PublishIntent>;
}

export class GenUiWidgetStoreError extends Error {
  constructor(
    readonly code: 'invalid_widget_id' | 'invalid_json' | 'too_large',
    message: string,
  ) {
    super(message);
    this.name = 'GenUiWidgetStoreError';
  }
}

function emptyFile(): SessionFile {
  return { version: 1, widgets: {} };
}

function assertWidgetId(widgetId: string): void {
  if (!widgetId || widgetId.length > MAX_WIDGET_ID_CHARS || /[\u0000-\u001f]/u.test(widgetId))
    throw new GenUiWidgetStoreError('invalid_widget_id', 'Invalid widget id.');
}

function assertJson(value: string | undefined): void {
  if (value === undefined) return;
  try {
    JSON.parse(value);
  } catch {
    throw new GenUiWidgetStoreError('invalid_json', 'Widget state must be JSON.');
  }
}

export class GenUiWidgetStore {
  private readonly dir: string;
  private readonly now: () => number;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(options: GenUiWidgetStoreOptions) {
    this.dir = join(options.dataDir, 'gen-ui');
    this.now = options.now ?? Date.now;
  }

  private path(sessionId: string): string {
    return join(this.dir, `${encodeURIComponent(sessionId)}.json`);
  }

  private async read(sessionId: string): Promise<SessionFile> {
    try {
      const parsed = JSON.parse(await readFile(this.path(sessionId), 'utf8')) as SessionFile;
      if (
        !parsed ||
        parsed.version !== 1 ||
        !parsed.widgets ||
        typeof parsed.widgets !== 'object' ||
        Array.isArray(parsed.widgets)
      )
        throw new Error('Invalid GenUI widget state file.');
      return parsed;
    } catch (error) {
      // 只有尚未创建文件表示空状态；读取失败时继续写入会覆盖已有内容。
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return emptyFile();
      throw error;
    }
  }

  private async write(sessionId: string, file: SessionFile): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const target = this.path(sessionId);
    const temp = `${target}.${process.pid}.${this.now()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(file), 'utf8');
      await rename(temp, target);
    } finally {
      try {
        await rm(temp, { force: true });
      } catch {
        // 清理失败不覆盖原始写入错误；不递归删除非本次写入的目录。
      }
    }
  }

  /** 同一会话的读改写串行执行，避免主窗口和 Mini Chat 同时保存时互相覆盖。 */
  private mutate<T>(sessionId: string, change: (file: SessionFile) => T): Promise<T> {
    const previous = this.chains.get(sessionId);
    const run = async (): Promise<T> => {
      try {
        await previous;
      } catch {
        // 上一次写入失败不影响这一次。
      }
      try {
        const file = await this.read(sessionId);
        const result = change(file);
        await this.write(sessionId, file);
        return result;
      } finally {
        if (this.chains.get(sessionId) === next) this.chains.delete(sessionId);
      }
    };
    const next: Promise<T> = run();
    this.chains.set(sessionId, next);
    return next;
  }

  async listStates(
    sessionId: string,
  ): Promise<readonly ({ widgetId: string } & GenUiWidgetStateRecord)[]> {
    const file = await this.read(sessionId);
    return Object.entries(file.widgets)
      .filter(([, entry]) => entry.state)
      .map(([widgetId, entry]) => ({ widgetId, ...entry.state! }));
  }

  async getLastSentModelStates(sessionId: string): Promise<ReadonlyMap<string, string>> {
    const file = await this.read(sessionId);
    const result = new Map<string, string>();
    for (const [widgetId, entry] of Object.entries(file.widgets)) {
      if (entry.lastSentModelContentJson !== undefined) {
        result.set(widgetId, entry.lastSentModelContentJson);
      }
    }
    return result;
  }

  /**
   * 轮次真正进入模型执行时记录本次送出的 modelContent 快照：
   * 只更新仍存在非空 modelContent 的卡片，不改写 entry.state，避免覆盖发送在途期间的新编辑。
   */
  markStatesSent(
    sessionId: string,
    states: readonly { readonly widgetId: string; readonly stateJson: string }[],
  ): Promise<void> {
    if (states.length === 0) return Promise.resolve();
    const previous = this.chains.get(sessionId);
    const run = async (): Promise<void> => {
      try {
        await previous;
      } catch {
        // 上一次写入失败不影响这一次。
      }
      try {
        const file = await this.read(sessionId);
        let changed = false;
        for (const { widgetId, stateJson } of states) {
          const entry = file.widgets[widgetId];
          const currentModel = entry?.state?.modelContentJson;
          if (!entry || currentModel === undefined || currentModel === 'null') continue;
          if (entry.lastSentModelContentJson === stateJson) continue;
          entry.lastSentModelContentJson = stateJson;
          changed = true;
        }
        if (changed) await this.write(sessionId, file);
      } finally {
        if (this.chains.get(sessionId) === next) this.chains.delete(sessionId);
      }
    };
    const next = run();
    this.chains.set(sessionId, next);
    return next;
  }

  /** 两个字段都为空表示清除状态。超过 100 个 widget 时淘汰最久没更新的状态。 */
  async setState(
    sessionId: string,
    widgetId: string,
    input: { modelContentJson?: string; privateContentJson?: string },
  ): Promise<number> {
    assertWidgetId(widgetId);
    assertJson(input.modelContentJson);
    assertJson(input.privateContentJson);
    const bytes =
      Buffer.byteLength(input.modelContentJson ?? '', 'utf8') +
      Buffer.byteLength(input.privateContentJson ?? '', 'utf8');
    if (bytes > GEN_UI_MAX_STATE_BYTES)
      throw new GenUiWidgetStoreError('too_large', 'Widget state is larger than 16 KiB.');
    return this.mutate(sessionId, (file) => {
      const updatedAt = this.now();
      const entry = (file.widgets[widgetId] ??= {});
      if (input.modelContentJson === undefined && input.privateContentJson === undefined) {
        delete entry.state;
        delete entry.lastSentModelContentJson;
      } else {
        entry.state = {
          ...(input.modelContentJson !== undefined
            ? { modelContentJson: input.modelContentJson }
            : {}),
          ...(input.privateContentJson !== undefined
            ? { privateContentJson: input.privateContentJson }
            : {}),
          updatedAt,
        };
        // 清空为 null/缺省时重置已发送快照，避免清空后再次选回原值被误判为未变更。
        if (input.modelContentJson === undefined || input.modelContentJson === 'null') {
          delete entry.lastSentModelContentJson;
        }
      }
      if (!entry.state && !entry.publish) delete file.widgets[widgetId];
      evictOldStates(file);
      return updatedAt;
    });
  }

  async getPublishRecord(sessionId: string, widgetId: string): Promise<GenUiPublishRecord | null> {
    const file = await this.read(sessionId);
    return file.widgets[widgetId]?.publish ?? null;
  }

  /** 用户点了“发布为网站”：记下这次发布对应哪个 widget（传入 turnId 时按轮次隔离）。 */
  markPublishIntent(
    sessionId: string,
    intent: { widgetId: string; contentSha256?: string; turnId?: string },
  ): Promise<void> {
    assertWidgetId(intent.widgetId);
    return this.mutate(sessionId, (file) => {
      const entry: PublishIntent = {
        widgetId: intent.widgetId,
        ...(intent.contentSha256 ? { contentSha256: intent.contentSha256 } : {}),
        at: this.now(),
      };
      if (intent.turnId) {
        const intents = (file.publishIntents ??= {});
        for (const [key, value] of Object.entries(intents)) {
          if (this.now() - value.at > PUBLISH_INTENT_TTL_MS) delete intents[key];
        }
        intents[intent.turnId] = entry;
        return;
      }
      file.publishIntent = entry;
    });
  }

  /** website_deploy 成功后调用：有未过期的发布意图就写入对应 widget 的发布记录。 */
  recordDeployment(
    sessionId: string,
    deployment: { nodeId: string; url: string; turnId?: string },
  ): Promise<GenUiPublishRecord | null> {
    return this.mutate(sessionId, (file) => {
      let intent: PublishIntent | undefined;
      if (deployment.turnId) {
        const intents = file.publishIntents;
        if (!intents) return null;
        intent = intents[deployment.turnId];
        if (intent) {
          delete intents[deployment.turnId];
          if (Object.keys(intents).length === 0) delete file.publishIntents;
        }
      } else {
        intent = file.publishIntent;
        if (intent) delete file.publishIntent;
      }
      if (!intent || this.now() - intent.at > PUBLISH_INTENT_TTL_MS) return null;
      const record: GenUiPublishRecord = {
        nodeId: deployment.nodeId,
        url: deployment.url,
        publishedAt: this.now(),
        ...(intent.contentSha256 ? { contentSha256: intent.contentSha256 } : {}),
      };
      (file.widgets[intent.widgetId] ??= {}).publish = record;
      return record;
    });
  }

  /**
   * Fork：把父会话的 widget 状态和发布记录整份复制给子会话（子会话复制了父会话的显示消息，
   * widgetId 即工具调用 id 不变）。fork 点之后的 widget 在子会话里不存在，发送时会被
   * “只带仍存在的 widget”过滤掉。未完成的发布意图不复制。
   */
  async copyForFork(input: { sourceSessionId: string; targetSessionId: string }): Promise<void> {
    let source: SessionFile;
    try {
      source = await this.read(input.sourceSessionId);
    } catch {
      // 复制会话不改写源记录。源卡片状态不可读时沿用原有降级行为，目标写入失败仍交给 fork 补偿。
      return;
    }
    if (Object.keys(source.widgets).length === 0) return;
    await this.mutate(input.targetSessionId, (file) => {
      for (const [widgetId, entry] of Object.entries(source.widgets)) {
        // 部分轮次 fork 可能早于父会话发送该状态的轮次，不复制 lastSentModelContentJson。
        file.widgets[widgetId] ??= {
          ...(entry.state ? { state: { ...entry.state } } : {}),
          ...(entry.publish ? { publish: { ...entry.publish } } : {}),
        };
      }
    });
  }

  /** Fork 失败补偿或会话删除：删掉会话的整份记录。 */
  async deleteSession(sessionId: string): Promise<void> {
    const previous = this.chains.get(sessionId);
    try {
      await previous;
    } catch {
      // 只关心删除本身。
    }
    await rm(this.path(sessionId), { force: true });
  }

  /** 回退 / 编辑消息后清理已不存在于会话里的 widget 状态与发布意图；无文件时直接返回。 */
  pruneWidgets(
    sessionId: string,
    keepWidgetIds: ReadonlySet<string>,
    options: { readonly resetSentStates?: boolean } = {},
  ): Promise<void> {
    const previous = this.chains.get(sessionId);
    const run = async (): Promise<void> => {
      try {
        await previous;
      } catch {
        // 上一次写入失败不影响这一次。
      }
      try {
        const file = await this.read(sessionId);
        if (!pruneMissingWidgets(file, keepWidgetIds, options.resetSentStates === true)) return;
        if (
          Object.keys(file.widgets).length === 0 &&
          !file.publishIntent &&
          !file.publishIntents
        ) {
          await rm(this.path(sessionId), { force: true });
          return;
        }
        await this.write(sessionId, file);
      } finally {
        if (this.chains.get(sessionId) === next) this.chains.delete(sessionId);
      }
    };
    const next = run();
    this.chains.set(sessionId, next);
    return next;
  }
}

function prunePublishIntents(file: SessionFile, keepWidgetIds: ReadonlySet<string>): boolean {
  let changed = false;
  if (file.publishIntent && !keepWidgetIds.has(file.publishIntent.widgetId)) {
    delete file.publishIntent;
    changed = true;
  }
  if (!file.publishIntents) return changed;
  for (const [turnId, intent] of Object.entries(file.publishIntents)) {
    if (!keepWidgetIds.has(intent.widgetId)) {
      delete file.publishIntents[turnId];
      changed = true;
    }
  }
  if (Object.keys(file.publishIntents).length === 0) {
    delete file.publishIntents;
  }
  return changed;
}

function pruneMissingWidgets(
  file: SessionFile,
  keepWidgetIds: ReadonlySet<string>,
  resetSentStates: boolean,
): boolean {
  let changed = false;
  for (const [widgetId, entry] of Object.entries(file.widgets)) {
    if (!keepWidgetIds.has(widgetId)) {
      delete file.widgets[widgetId];
      changed = true;
    } else if (resetSentStates && entry.lastSentModelContentJson !== undefined) {
      delete entry.lastSentModelContentJson;
      changed = true;
    }
  }
  return prunePublishIntents(file, keepWidgetIds) || changed;
}

function evictOldStates(file: SessionFile): void {
  const withState = Object.entries(file.widgets).filter(([, entry]) => entry.state);
  if (withState.length <= GEN_UI_MAX_WIDGETS_PER_SESSION) return;
  withState
    .sort(([, a], [, b]) => a.state!.updatedAt - b.state!.updatedAt)
    .slice(0, withState.length - GEN_UI_MAX_WIDGETS_PER_SESSION)
    .forEach(([widgetId, entry]) => {
      delete entry.state;
      delete entry.lastSentModelContentJson;
      if (!entry.publish) delete file.widgets[widgetId];
    });
}
