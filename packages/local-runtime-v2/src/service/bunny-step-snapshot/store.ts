/**
 * Writes and prunes the step snapshot directory (layout in contracts.ts). One writer per
 * directory: the store belongs to one dataDir and refuses a directory written for another.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import {
  STEP_SNAPSHOT_SCHEMA_VERSION,
  type PhaseSnapshot,
  type StepManifest,
} from './contracts.js';

const META_FILE = 'meta.json';
const STEPS_DIR = 'steps';
/** @internal Exported only for focused tests. */
export const BLOBS_DIR = 'blobs';
const STEP_FILE = /^(\d+)\.json$/u;

export function stepIdOf(seq: number): string {
  return String(seq).padStart(8, '0');
}

function blobPath(dir: string, sha: string): string {
  return join(dir, BLOBS_DIR, sha.slice(0, 2), `${sha}.gz`);
}

function phaseBlobs(phase: PhaseSnapshot | undefined): string[] {
  if (!phase) return [];
  const shas: string[] = [];
  for (const file of Object.values(phase.files)) if (file.sha) shas.push(file.sha);
  for (const table of Object.values(phase.tables)) shas.push(...table.chunks);
  if (phase.settings) shas.push(phase.settings.sha);
  return shas;
}

/** Manifests on disk, oldest first; unreadable ones are skipped. */
export function readManifests(dir: string): StepManifest[] {
  const stepsDir = join(dir, STEPS_DIR);
  if (!existsSync(stepsDir)) return [];
  const manifests: StepManifest[] = [];
  for (const name of readdirSync(stepsDir)) {
    if (!STEP_FILE.test(name)) continue;
    try {
      manifests.push(JSON.parse(readFileSync(join(stepsDir, name), 'utf8')) as StepManifest);
    } catch {
      // A torn write from a crash: the step is lost, the others stay usable.
    }
  }
  return manifests.sort((a, b) => a.seq - b.seq);
}

async function writeAtomic(path: string, content: string | Buffer): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, content);
  await rename(tmp, path);
}

export class StepSnapshotStore {
  private nextSeq = 1;

  constructor(
    readonly dir: string,
    /** How many steps to keep; older ones are deleted with the blobs only they used. */
    private readonly keep: number,
    private readonly nowMs: () => number,
  ) {}

  /** Creates the directory on first use; returns the kept manifests, oldest first. */
  async open(dataDir: string): Promise<StepManifest[]> {
    await mkdir(join(this.dir, STEPS_DIR), { recursive: true });
    await mkdir(join(this.dir, BLOBS_DIR), { recursive: true });
    const metaPath = join(this.dir, META_FILE);
    if (existsSync(metaPath)) {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { dataDir?: unknown };
      if (meta.dataDir !== dataDir) {
        throw new Error(
          `step snapshots at ${this.dir} belong to ${String(meta.dataDir)}, not ${dataDir}`,
        );
      }
    } else {
      const meta = {
        schemaVersion: STEP_SNAPSHOT_SCHEMA_VERSION,
        dataDir,
        createdAtMs: this.nowMs(),
      };
      await writeAtomic(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
    }
    const manifests = readManifests(this.dir);
    this.nextSeq = (manifests.at(-1)?.seq ?? 0) + 1;
    return manifests;
  }

  allocateSeq(): number {
    const seq = this.nextSeq;
    this.nextSeq += 1;
    return seq;
  }

  /** Stores one content once; returns its hash and the bytes it added (0 when already there). */
  async putBlob(content: Buffer): Promise<{ sha: string; storedBytes: number }> {
    const sha = createHash('sha256').update(content).digest('hex');
    const path = blobPath(this.dir, sha);
    if (existsSync(path)) return { sha, storedBytes: 0 };
    await mkdir(join(this.dir, BLOBS_DIR, sha.slice(0, 2)), { recursive: true });
    const zipped = gzipSync(content);
    await writeAtomic(path, zipped);
    // Read-only, so a fork that is handed a blob path by mistake cannot rewrite history.
    await chmod(path, 0o444);
    return { sha, storedBytes: zipped.length };
  }

  async writeManifest(manifest: StepManifest): Promise<void> {
    await writeAtomic(
      join(this.dir, STEPS_DIR, `${manifest.stepId}.json`),
      `${JSON.stringify(manifest)}\n`,
    );
  }

  /**
   * Keeps the newest `keep` steps; deletes older manifests and every blob no kept step uses.
   * Returns the ids of the deleted steps.
   */
  async prune(): Promise<string[]> {
    const manifests = readManifests(this.dir);
    const dropped = manifests.slice(0, Math.max(0, manifests.length - this.keep));
    if (dropped.length === 0) return [];
    for (const manifest of dropped) {
      await rm(join(this.dir, STEPS_DIR, `${manifest.stepId}.json`), { force: true });
    }
    const used = new Set<string>();
    for (const manifest of manifests.slice(dropped.length)) {
      for (const sha of [...phaseBlobs(manifest.start), ...phaseBlobs(manifest.end)]) used.add(sha);
    }
    const blobsDir = join(this.dir, BLOBS_DIR);
    for (const bucket of await readdir(blobsDir)) {
      await pruneBucket(join(blobsDir, bucket), used);
    }
    return dropped.map((manifest) => manifest.stepId);
  }
}

async function pruneBucket(bucketDir: string, used: ReadonlySet<string>): Promise<void> {
  let names: string[];
  try {
    names = await readdir(bucketDir);
  } catch {
    return;
  }
  let left = names.length;
  for (const name of names) {
    if (used.has(name.replace(/\.gz$/u, ''))) continue;
    await rm(join(bucketDir, name), { force: true });
    left -= 1;
  }
  if (left > 0) return;
  try {
    await rmdir(bucketDir);
  } catch {
    // Another writer put a blob back into this bucket; keep it.
  }
}
