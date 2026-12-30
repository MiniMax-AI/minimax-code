/**
 * Reads the state a Bunny turn answers from: the memory files and space briefs it reads into its
 * prompt, the Bunny tables behind its state block (spaces, tasks, the working-state ledger, what
 * the last delta block delivered), and the settings that steer it.
 */
import { type Dirent, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';

import { eq } from 'drizzle-orm';

import { resolveLocalRuntimeLocale } from '../../infra/config/locale.js';
import { readBunnyStoreSnapshot } from '../../infra/db/bunny-store-snapshot.js';
import type { AppDb } from '../../infra/db/client.js';
import { preferences } from '../../infra/db/schema/preferences.js';
import { sessions } from '../../infra/db/schema/sessions.js';
import { configValues, preferenceValues } from '../bunny-state-history/index.js';
import {
  TABLE_CHUNK_ROWS,
  type PhaseSnapshot,
  type SnapshotFile,
  type SnapshotTable,
  type TurnSettings,
} from './contracts.js';

/** Prompt text only; media and archives under these roots are never read back as text. */
const TEXT_EXTENSIONS = new Set(['.md', '.json', '.jsonl', '.txt', '.yaml', '.yml']);
const SKIPPED_FILE = /^\.DS_Store$|\.tmp(?:[-.][\w-]*)?$|~$/u;

export interface CaptureSource {
  readonly dataDir: string;
  /** Undefined while the Bunny store is unavailable: its stand-in is empty, not the real state. */
  readonly bunnyDb: AppDb | undefined;
  readonly db: AppDb;
  readonly config: () => unknown;
  readonly maxFileBytes: number;
  /** Bytes one phase reads in all; files past it are listed as `over_budget`, not read. */
  readonly maxTotalBytes: number;
}

type PutBlob = (content: Buffer) => Promise<{ sha: string; storedBytes: number }>;

function entries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function keepFile(name: string): boolean {
  return !SKIPPED_FILE.test(name) && TEXT_EXTENSIONS.has(extname(name).toLowerCase());
}

function walk(dataDir: string, rel: string, out: string[]): void {
  for (const entry of entries(join(dataDir, ...rel.split('/')))) {
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) walk(dataDir, child, out);
    else if (entry.isFile() && keepFile(entry.name)) out.push(child);
  }
}

/**
 * dataDir-relative files a Bunny turn reads: everything under bunny/memory, the memory state,
 * the top-level files of each space directory (context.md, context-archive.md, meta.json; not
 * artifacts/), and the global memories directory.
 *
 * @internal Exported only for focused tests.
 */
export function snapshotFilePaths(dataDir: string): string[] {
  const out: string[] = [];
  walk(dataDir, 'bunny/memory', out);
  out.push('bunny/.memory-state.json');
  for (const space of entries(join(dataDir, 'bunny', 'spaces'))) {
    if (!space.isDirectory()) continue;
    for (const entry of entries(join(dataDir, 'bunny', 'spaces', space.name))) {
      if (entry.isFile() && keepFile(entry.name))
        out.push(`bunny/spaces/${space.name}/${entry.name}`);
    }
  }
  walk(dataDir, 'memories', out);
  return out.sort();
}

type Put = (content: Buffer) => Promise<string>;

/** A file as it was at the boundary: its bytes, or why they were not kept. */
type FrozenFile = { readonly size: number } & (
  | { readonly content: Buffer }
  | { readonly skipped: NonNullable<SnapshotFile['skipped']> }
);

function freezeFile(
  absolute: string,
  maxFileBytes: number,
  budgetBytes: number,
): FrozenFile | undefined {
  let size: number;
  try {
    const stat = lstatSync(absolute);
    if (!stat.isFile()) return undefined;
    size = stat.size;
  } catch {
    return undefined;
  }
  if (size > maxFileBytes) return { size, skipped: 'too_large' };
  if (size > budgetBytes) return { size, skipped: 'over_budget' };
  try {
    return { size, content: readFileSync(absolute) };
  } catch {
    return { size, skipped: 'unreadable' };
  }
}

/**
 * Reads the files of one phase in path order. The read runs on the event bus, so it is bounded:
 * once maxTotalBytes are read, later files keep their size but not their content.
 *
 * @internal Exported only for focused tests.
 */
export function freezeFiles(
  dataDir: string,
  paths: readonly string[],
  limits: { readonly maxFileBytes: number; readonly maxTotalBytes: number },
): [string, FrozenFile][] {
  const files: [string, FrozenFile][] = [];
  let budget = limits.maxTotalBytes;
  for (const path of paths) {
    const file = freezeFile(join(dataDir, ...path.split('/')), limits.maxFileBytes, budget);
    if (!file) continue;
    if ('content' in file) budget -= file.content.length;
    files.push([path, file]);
  }
  return files;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function optionalNumber(value: unknown): number | null | undefined {
  return typeof value === 'number' || value === null ? value : undefined;
}

function sessionExtra(db: AppDb, sessionId: string): Record<string, unknown> | undefined {
  try {
    const row = db
      .select({ extra: sessions.extraDataJson })
      .from(sessions)
      .where(eq(sessions.sessionId, sessionId))
      .get();
    if (!row) return undefined;
    const parsed: unknown = JSON.parse(row.extra);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function sessionModel(db: AppDb, sessionId: string): TurnSettings['model'] {
  const extra = sessionExtra(db, sessionId);
  if (!extra) return undefined;
  const variant = extra.effectiveModelVariant;
  const contextWindow = optionalNumber(extra.effectiveModelContextWindow);
  const maxOutputTokens = optionalNumber(extra.effectiveModelMaxOutputTokens);
  return {
    id: typeof extra.effectiveModel === 'string' ? extra.effectiveModel : null,
    ...(typeof variant === 'string' || variant === null ? { variant } : {}),
    ...(extra.effectiveModelThinking !== undefined
      ? { thinking: extra.effectiveModelThinking }
      : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
}

/**
 * The session's model selection and the UI language at this boundary. A session row that cannot
 * be read leaves the model out; it never fails the capture.
 *
 * @internal Exported only for focused tests.
 */
export function freezeTurnSettings(
  db: AppDb,
  sessionId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): TurnSettings {
  const model = sessionId ? sessionModel(db, sessionId) : undefined;
  const electron = nonEmpty(env.MAVIS_ELECTRON_LOCALE);
  const next = nonEmpty(env.NEXT_PUBLIC_LOCALE);
  return {
    ...(model ? { model } : {}),
    locale: {
      ...(electron ? { MAVIS_ELECTRON_LOCALE: electron } : {}),
      ...(next ? { NEXT_PUBLIC_LOCALE: next } : {}),
      resolved: resolveLocalRuntimeLocale(),
    },
  };
}

/** The state at one lifecycle boundary, read synchronously so nothing after it leaks in. */
export interface FrozenPhase {
  readonly atMs: number;
  readonly trigger: string;
  readonly startedAt: number;
  readonly dumps: [string, Record<string, unknown>[]][];
  readonly highWater: Record<string, number>;
  readonly settingsJson: string;
  readonly turn: TurnSettings;
  readonly files: [string, FrozenFile][];
}

export function freezePhase(
  source: CaptureSource,
  context: {
    readonly atMs: number;
    readonly trigger: string;
    readonly startedAt: number;
    readonly sessionId?: string;
  },
): FrozenPhase {
  const { sessionId, ...phase } = context;
  const { dumps, highWater } = readBunnyStoreSnapshot(source.bunnyDb);
  const settingsJson = JSON.stringify({
    preferences: preferenceValues(
      source.db
        .select({ key: preferences.key, valueJson: preferences.valueJson })
        .from(preferences)
        .all(),
    ),
    config: configValues(source.config()),
  });
  const turn = freezeTurnSettings(source.db, sessionId);
  const files = freezeFiles(source.dataDir, snapshotFilePaths(source.dataDir), source);
  return { ...phase, dumps, highWater, settingsJson, turn, files };
}

async function storeTables(
  dumps: [string, Record<string, unknown>[]][],
  put: Put,
): Promise<Record<string, SnapshotTable>> {
  const tables: Record<string, SnapshotTable> = {};
  for (const [table, rows] of dumps) {
    const chunks: string[] = [];
    for (let at = 0; at < rows.length; at += TABLE_CHUNK_ROWS) {
      chunks.push(await put(Buffer.from(JSON.stringify(rows.slice(at, at + TABLE_CHUNK_ROWS)))));
    }
    tables[table] = { rows: rows.length, chunks };
  }
  return tables;
}

/** Stores a frozen phase's blobs; the background half of a capture. */
export async function persistPhase(frozen: FrozenPhase, putBlob: PutBlob): Promise<PhaseSnapshot> {
  let storedBytes = 0;
  const put: Put = async (content) => {
    const blob = await putBlob(content);
    storedBytes += blob.storedBytes;
    return blob.sha;
  };

  const files: Record<string, SnapshotFile> = {};
  for (const [path, file] of frozen.files) {
    if (!('content' in file)) {
      files[path] = { size: file.size, skipped: file.skipped };
      continue;
    }
    try {
      files[path] = { sha: await put(file.content), size: file.size };
    } catch {
      files[path] = { size: file.size, skipped: 'unreadable' };
    }
  }
  const tables = await storeTables(frozen.dumps, put);
  const settings = { sha: await put(Buffer.from(frozen.settingsJson)) };

  return {
    atMs: frozen.atMs,
    trigger: frozen.trigger,
    files,
    tables,
    highWater: frozen.highWater,
    settings,
    turn: frozen.turn,
    storedBytes,
    captureMs: Math.round((performance.now() - frozen.startedAt) * 10) / 10,
  };
}
