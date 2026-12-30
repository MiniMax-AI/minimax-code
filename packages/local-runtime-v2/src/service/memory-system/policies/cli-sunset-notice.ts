import { readFile, stat } from 'node:fs/promises';
import type { AppDb } from '../../../infra/db/client.js';
import { readPreferenceValue, upsertPreferenceValue } from '../../../infra/db/preference-values.js';

const FIRST_BOOT_KEY = 'cliSunsetNotice.firstBootAt';
const FIRST_FIRED_KEY = 'cliSunsetNotice.firstFiredAt';
const NOTICE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const REMOVED_CLI_PATTERN =
  /\bmavis\s+(?:agent|communication|cron|im|session|memory|skill|hook|spawn)\b/;
const TEAM_CLI_PATTERN = /\bmavis\s+team\b/;

export interface CliSunsetCandidateFile {
  readonly path: string;
  readonly content: string;
  readonly mtimeMs: number;
}

export interface CliSunsetMemoryNotice {
  readonly paths: string[];
  readonly teamPaths: string[];
}

/** Owns the bounded compatibility notice state for stale Memory CLI instructions. */
export class CliSunsetNotice {
  constructor(private readonly db: AppDb) {}

  async evaluate(
    nowMs: number,
    loadFiles: () => Promise<readonly CliSunsetCandidateFile[]>,
  ): Promise<CliSunsetMemoryNotice | undefined> {
    try {
      const firstFiredAt = asUnixMs(readPreferenceValue(this.db, FIRST_FIRED_KEY));
      if (firstFiredAt !== undefined && nowMs >= firstFiredAt + NOTICE_WINDOW_MS) {
        return undefined;
      }

      let firstBootAt = asUnixMs(readPreferenceValue(this.db, FIRST_BOOT_KEY));
      if (firstBootAt === undefined) {
        firstBootAt = nowMs;
        upsertPreferenceValue(this.db, FIRST_BOOT_KEY, nowMs);
      }

      const staleFiles = (await loadFiles()).filter((file) => file.mtimeMs < firstBootAt);
      const paths = staleFiles
        .filter((file) => REMOVED_CLI_PATTERN.test(file.content))
        .map((file) => file.path);
      const teamPaths = staleFiles
        .filter((file) => TEAM_CLI_PATTERN.test(file.content))
        .map((file) => file.path);
      if (paths.length === 0 && teamPaths.length === 0) return undefined;

      if (firstFiredAt === undefined) {
        upsertPreferenceValue(this.db, FIRST_FIRED_KEY, nowMs);
      }
      return { paths, teamPaths };
    } catch {
      return undefined;
    }
  }
}

function asUnixMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export interface CliSunsetNoticeEvaluator {
  evaluate(
    nowMs: number,
    loadFiles: () => Promise<readonly CliSunsetCandidateFile[]>,
  ): Promise<{ paths: string[]; teamPaths: string[] } | undefined>;
}

/** Load memory files as sniff candidates; unreadable/missing entries are skipped. */
export async function loadCliSunsetCandidates(input: {
  mainPath: string | undefined;
  mainContent: string;
  userPath: string | undefined;
  userContent: string;
  topicPaths: string[];
}): Promise<CliSunsetCandidateFile[]> {
  const candidates = await Promise.all([
    withMtime(input.mainPath, async () => input.mainContent),
    withMtime(input.userPath, async () => input.userContent),
    ...input.topicPaths.map((path) => withMtime(path, () => readFile(path, 'utf8'))),
  ]);
  return candidates.filter((c): c is CliSunsetCandidateFile => c !== undefined);
}

async function withMtime(
  path: string | undefined,
  read: () => Promise<string>,
): Promise<CliSunsetCandidateFile | undefined> {
  if (!path) return undefined;
  try {
    const [content, stats] = await Promise.all([read(), stat(path)]);
    return { path, content, mtimeMs: stats.mtimeMs };
  } catch {
    return undefined;
  }
}
