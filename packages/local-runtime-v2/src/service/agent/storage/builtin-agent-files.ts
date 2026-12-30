import { constants as fsConstants } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import { resolveBunnyHomeDir } from '@mavis/shared/local-runtime-paths';

import {
  publishFileIfAbsent,
  replaceFileAtomically,
  type FilePublicationOutcome,
} from '../../../infra/file/jsonl.js';
import type {
  AgentStoreConfig,
  BuiltinCorruptedConfigRepair,
  BuiltinCorruptedConfigReplacement,
} from '../contracts.js';
import {
  AgentConfigRevisionConflictError,
  documentRevision,
  rawDigest,
  type AgentFiles,
} from './agent-files.js';
import { namesBothModelTiers, type AgentModelMode } from './agent-model-mode.js';
import {
  AgentConfigError,
  asPlainObject,
  decodeCanonicalUtf8,
  optionalModel,
  optionalModelMode,
  optionalPositiveInteger,
  optionalText,
  parseBuiltinCanonicalAgentMarkdown,
  parseCanonicalAgentMarkdownSource,
  readStableAgentMarkdown,
  serializeBuiltinCanonicalAgentConfig,
  validateAgentAvatar,
  type BuiltinCanonicalAgentConfigForWrite,
} from './canonical-agent-config.js';

const SYSTEM_PROMPT_FILE = 'agent.md';

/**
 * The model group an unusable Builtin source still holds. Undefined when the
 * bytes are not UTF-8 or the frontmatter does not parse as a YAML mapping;
 * otherwise each value that passes the same check as the full read, and none
 * that fails it.
 *
 * @internal Exported only for focused tests; production reads it here.
 */
export function parseBuiltinModelGroup(raw: Buffer):
  | {
      readonly model?: string;
      readonly effort?: string;
      readonly modelMode?: AgentModelMode;
      readonly contextWindow?: number;
      readonly maxOutputTokens?: number;
    }
  | undefined {
  let source: Record<string, unknown>;
  try {
    source = parseCanonicalAgentMarkdownSource(decodeCanonicalUtf8(raw)).frontmatter;
  } catch (error) {
    if (error instanceof AgentConfigError) return undefined;
    throw error;
  }
  return salvagedBuiltinModelGroup(source);
}

/** Each value of an unusable Builtin source that passes the same check as the full read. */
function salvagedBuiltinModelGroup(source: Record<string, unknown>) {
  const mavis = asPlainObject(source['x-mavis']) ?? {};
  const model = validOrUndefined(() => optionalModel(source));
  const modelMode = validOrUndefined(() => optionalModelMode(source));
  // A source naming both tiers fails the full read, so salvaging either half
  // would resurrect a contradictory group the canonical parser rejects.
  if (namesBothModelTiers(model, modelMode)) return undefined;
  const effort = validOrUndefined(() => optionalText(source, 'effort'));
  const contextWindow = validOrUndefined(() => optionalPositiveInteger(mavis, 'contextWindow'));
  const maxOutputTokens = validOrUndefined(() => optionalPositiveInteger(mavis, 'maxOutputTokens'));
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(modelMode ? { modelMode } : {}),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  };
}

function validOrUndefined<T>(read: () => T | undefined): T | undefined {
  try {
    return read();
  } catch (error) {
    if (error instanceof AgentConfigError) return undefined;
    throw error;
  }
}

/**
 * Names the step that failed while repairing a corrupted Builtin source, so
 * the caller can log where the repair stopped without exposing paths or
 * content. `template` is a replacement builder that failed before anything was
 * archived; `archiveFile` is set once the original bytes are safely archived.
 */
export class BuiltinAgentConfigRepairError extends Error {
  constructor(
    readonly stage: 'template' | 'archive' | 'rewrite',
    readonly failure: unknown,
    readonly archiveFile?: string,
  ) {
    super(`Builtin Agent configuration repair failed during ${stage}.`);
    this.name = 'BuiltinAgentConfigRepairError';
  }
}

/**
 * Whole-file writes of a Builtin source `.builtin/<name>/agent.md`: seed a
 * missing file, reload a valid one to the bundled content, and archive then
 * rewrite a corrupted one. Each runs under the `.builtin:<name>` lock that
 * AgentFiles uses for every other operation on the same Builtin source.
 */
export class BuiltinAgentFiles {
  constructor(
    private readonly files: AgentFiles,
    private readonly dataDir: string,
  ) {}

  /** Bunny's workspace is always its home directory; other Builtins read their config file. */
  config(name: string): Promise<AgentStoreConfig | null> {
    if (name !== BUNNY_AGENT_NAME) return this.files.getConfig(name);
    return Promise.resolve({ defaultWorkspaceDir: resolveBunnyHomeDir(this.dataDir) });
  }

  /**
   * Seeds a Builtin source only when its canonical file is absent. Reports
   * whether this call published it, so a racing writer can tell it lost.
   */
  seed(name: string, config: BuiltinCanonicalAgentConfigForWrite): Promise<FilePublicationOutcome> {
    return this.files.withLock(`.builtin:${name}`, async () => {
      const agentDir = this.files.builtinAgentDir(name);
      await this.files.ensureSafeAgentDirectory(agentDir);
      await this.validateForWrite(agentDir, name, config);
      const filePath = join(agentDir, SYSTEM_PROMPT_FILE);
      const serialized = serializeBuiltinCanonicalAgentConfig({ config });
      return publishFileIfAbsent(filePath, serialized, async (temporaryPath) => {
        parseBuiltinCanonicalAgentMarkdown(await readFile(temporaryPath, 'utf8'), name, {
          requireFeaturePolicy: true,
        });
      });
    });
  }

  /**
   * Startup-only reload of a valid Builtin source to the current bundled
   * content. Unlike a Config PUT this may change every field, so it bypasses
   * the model-only guard. It compares against the revision the caller read and
   * skips (`conflict`) when the file changed since; identical bytes are left
   * alone (`unchanged`) so an unchanged startup does not touch the file.
   */
  reload(
    name: string,
    config: BuiltinCanonicalAgentConfigForWrite,
    expectedRevision: string,
  ): Promise<'rewritten' | 'unchanged' | 'conflict'> {
    return this.files.withLock(`.builtin:${name}`, async () => {
      const agentDir = this.files.builtinAgentDir(name);
      await this.files.ensureSafeAgentDirectory(agentDir);
      let current: string;
      try {
        current = await readStableAgentMarkdown({
          agentDir,
          routeName: name,
          trustedRoot: this.dataDir,
        });
      } catch (error) {
        if (error instanceof AgentConfigError && error.code === 'AGENT_CONFIG_NOT_FOUND') {
          return 'conflict';
        }
        throw error;
      }
      if (documentRevision(current) !== expectedRevision) return 'conflict';
      const serialized = serializeBuiltinCanonicalAgentConfig({ config });
      if (serialized === current) return 'unchanged';
      await this.validateForWrite(agentDir, name, config);
      await replaceFileAtomically(join(agentDir, SYSTEM_PROMPT_FILE), serialized, async (path) => {
        parseBuiltinCanonicalAgentMarkdown(await readFile(path, 'utf8'), name, {
          requireFeaturePolicy: true,
        });
      });
      return 'rewritten';
    });
  }

  /**
   * Repair for a Builtin source that exists but can no longer be read as a
   * valid config: at startup for every Builtin, at use time for Bunny. Before
   * the bundled baseline replaces it, the exact bytes are copied beside it as
   * `.agent.md.corrupted.<sha256>.raw` so user edits stay recoverable. A
   * replacement builder gets the model group of those same bytes and runs
   * before the archive, so its failure leaves no archive behind. If archiving
   * fails the original is left untouched; if the file changed after it was
   * archived, the newer bytes are not replaced. A source that is valid or
   * missing again by the time the lock is held is left as it is (`skipped`).
   */
  repair(
    name: string,
    replacement: BuiltinCorruptedConfigReplacement,
  ): Promise<BuiltinCorruptedConfigRepair> {
    return this.files.withLock(`.builtin:${name}`, async () => {
      const agentDir = this.files.builtinAgentDir(name);
      const filePath = join(agentDir, SYSTEM_PROMPT_FILE);
      let raw: Buffer;
      let config: BuiltinCanonicalAgentConfigForWrite;
      let archiveFile: string;
      try {
        await this.files.ensureSafeAgentDirectory(agentDir);
        const skipped = await this.reasonToSkipRepair(name);
        if (skipped) return { skipped };
        raw = await readRegularFileBytes(filePath);
      } catch (error) {
        throw new BuiltinAgentConfigRepairError('archive', error);
      }
      try {
        config =
          typeof replacement === 'function'
            ? await replacement(parseBuiltinModelGroup(raw))
            : replacement;
      } catch (error) {
        throw new BuiltinAgentConfigRepairError('template', error);
      }
      try {
        archiveFile = `.${SYSTEM_PROMPT_FILE}.corrupted.${rawDigest(raw)}.raw`;
        await publishVerifiedRawArchive(join(agentDir, archiveFile), raw);
      } catch (error) {
        throw new BuiltinAgentConfigRepairError('archive', error);
      }
      try {
        if (!(await readRegularFileBytes(filePath)).equals(raw)) {
          throw new AgentConfigRevisionConflictError();
        }
        await this.validateForWrite(agentDir, name, config);
        const serialized = serializeBuiltinCanonicalAgentConfig({ config });
        await replaceFileAtomically(filePath, serialized, async (temporaryPath) => {
          parseBuiltinCanonicalAgentMarkdown(await readFile(temporaryPath, 'utf8'), name, {
            requireFeaturePolicy: true,
          });
        });
      } catch (error) {
        throw new BuiltinAgentConfigRepairError('rewrite', error, archiveFile);
      }
      return { archiveFile };
    });
  }

  /**
   * The caller judged the source corrupted before it awaited the bundled
   * template and the model group. Meanwhile the user may have fixed and saved
   * it, or an old ACP client may have deleted it and a Turn reseeded it. The
   * raw-bytes checks in repair() would accept such a file, and the fix,
   * including a just-saved model, would be replaced by a baseline built
   * without that model. So under the lock, run the same full read as the
   * startup check (getBuiltinCanonicalConfig, avatar included; a YAML-only
   * parse would miss AGENT_CONFIG_AVATAR_INVALID) and repair only a source
   * that is still unusable.
   */
  private async reasonToSkipRepair(name: string): Promise<'now_valid' | 'missing' | undefined> {
    try {
      await this.files.getBuiltinCanonicalConfig(name);
      return 'now_valid';
    } catch (error) {
      if (!(error instanceof AgentConfigError)) throw error;
      return error.code === 'AGENT_CONFIG_NOT_FOUND' ? 'missing' : undefined;
    }
  }

  private async validateForWrite(
    agentDir: string,
    routeName: string,
    config: BuiltinCanonicalAgentConfigForWrite,
  ): Promise<void> {
    parseBuiltinCanonicalAgentMarkdown(
      serializeBuiltinCanonicalAgentConfig({ config }),
      routeName,
      { requireFeaturePolicy: true },
    );
    if (config.xMavis?.avatar) {
      await validateAgentAvatar(agentDir, config.xMavis.avatar, this.dataDir);
    }
  }
}

/** Reads raw bytes without following a linked agent.md out of the Agent directory. */
async function readRegularFileBytes(filePath: string): Promise<Buffer> {
  const handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isFile()) {
      throw new AgentConfigError(
        'AGENT_CONFIG_INVALID',
        'agent.md',
        'Agent configuration must be a regular file.',
      );
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * Same immutable-copy contract as the legacy template archive, but the bytes
 * are verified after a fresh publication too: the source may be replaced only
 * once this exact copy is readable from disk.
 */
async function publishVerifiedRawArchive(archivePath: string, raw: Buffer): Promise<void> {
  await publishFileIfAbsent(archivePath, raw);
  const metadata = await lstat(archivePath);
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size !== raw.length) {
    throw new Error('Corrupted Builtin config archive is not the expected regular file.');
  }
  if (!(await readFile(archivePath)).equals(raw)) {
    throw new Error('Corrupted Builtin config archive does not match the current source.');
  }
}
