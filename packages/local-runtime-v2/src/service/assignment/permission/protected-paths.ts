import path from 'node:path';

import { isInside, type RuntimeProtectedRoot } from '../../permission/index.js';
import {
  SPACE_ARTIFACTS_DIR,
  SPACE_CONTEXT_ARCHIVE_FILE,
  type CoordinatorRoster,
  type SessionRecord,
} from '../../session-system/index.js';
import { isCoordinatorAgent } from '@mavis/shared/agent-coordination';
import {
  resolvePermissionRuntimeDirectory,
  resolvePermissionSpaceContextArchive,
  resolvePermissionSpaceContextFile,
  resolvePermissionTaskSpaceFiles,
} from '../../coordinator-text/index.js';

/** Directories only their owners write: the memory pipeline, the runtime and, for spaces, the coordinator. */
export interface AssignmentProtectedRoots {
  readonly memory: string;
  readonly spaces?: string;
  /** Directories only the runtime writes: the Bunny database and trash. */
  readonly runtime?: readonly string[];
}

/**
 * Bunny's runtime protected roots, for every Session, in the order they are checked:
 *
 * - The memory directory belongs to the memory pipeline (remember, background
 *   upkeep, settings saves), Bunny's own Sessions included.
 * - The Bunny database (`<bunny>/data/`) and trash (`<bunny>/.trash/`) belong
 *   to the runtime, Bunny's own Sessions included.
 * - A space's own files are the coordinator's: `context.md`, the `meta.json`
 *   mirror, `data/` and `.db/`. Every other Session only reads them; the
 *   coordinator writes them through its space tools.
 * - No Session writes a space's `context.md` directly, the coordinator
 *   included: only `bunny_task_space_context_write` checks the revision a user edit
 *   moved. No Session writes `context-archive.md` either: only the runtime's
 *   tidy appends the summaries it replaced.
 */
export function assignmentProtectedRoots(
  roots: AssignmentProtectedRoots,
  roster: CoordinatorRoster,
): RuntimeProtectedRoot<SessionRecord>[] {
  return [
    {
      directory: roots.memory,
      reason:
        'Bunny memory files are maintained by the memory pipeline only; use the remember tool instead of writing them directly.',
    },
    ...(roots.runtime ?? []).map((directory) => ({
      directory,
      get reason(): string {
        return resolvePermissionRuntimeDirectory();
      },
    })),
    ...(roots.spaces
      ? [
          {
            directory: roots.spaces,
            protects: protectsSpaceFiles,
            exempts: (session: SessionRecord | undefined) =>
              isCoordinatorAgent(roster.coordinationOf(session?.agentName)),
            get reason(): string {
              return resolvePermissionTaskSpaceFiles();
            },
          },
          {
            directory: roots.spaces,
            protects: protectsSpaceFile('context.md'),
            get reason(): string {
              return resolvePermissionSpaceContextFile();
            },
          },
          {
            directory: roots.spaces,
            protects: protectsSpaceFile(SPACE_CONTEXT_ARCHIVE_FILE),
            get reason(): string {
              return resolvePermissionSpaceContextArchive();
            },
          },
        ]
      : []),
  ];
}

/** A protected path of `<spacesRoot>/<space>/`, or a whole space directory. */
function protectsSpaceFiles(root: string, target: string): boolean {
  if (!isInside(root, target)) return false;
  const [, ...rest] = path.relative(root, target).split(path.sep);
  // Deleting or moving a whole space directory also removes its context.md.
  return rest.length === 0 || isProtectedSpacePath(rest.join(path.sep));
}

/**
 * `<spacesRoot>/<space>/<name>`, written by no Session, the coordinator included: `context.md`
 * goes through the space commands, `context-archive.md` only through the runtime's tidy.
 */
function protectsSpaceFile(name: string): (root: string, target: string) => boolean {
  return (root, target) => {
    if (!isInside(root, target)) return false;
    const [, ...rest] = path.relative(root, target).split(path.sep);
    return rest.length === 1 && rest[0]?.toLowerCase() === name;
  };
}

/** Files directly under a space directory that only Bunny and the runtime write (lower case). */
const PROTECTED_SPACE_FILES: ReadonlySet<string> = new Set([
  'context.md',
  'context-archive.md',
  'meta.json',
]);
/** Directories directly under a space directory that only Bunny and the runtime write. */
const PROTECTED_SPACE_DIRECTORIES: ReadonlySet<string> = new Set(['data', '.db']);

/**
 * `context.md`, `meta.json`, `data/**` and `.db/**`, relative to a space directory. APFS
 * and NTFS ignore case by default, so the names are compared that way.
 */
export function isProtectedSpacePath(relative: string): boolean {
  const [first = '', ...rest] = relative.split(/[\\/]/);
  const name = first.toLowerCase();
  return rest.length === 0
    ? PROTECTED_SPACE_FILES.has(name) ||
        PROTECTED_SPACE_DIRECTORIES.has(name) ||
        name === SPACE_ARTIFACTS_DIR
    : PROTECTED_SPACE_DIRECTORIES.has(name);
}
