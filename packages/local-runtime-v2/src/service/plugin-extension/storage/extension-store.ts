import { rm } from 'node:fs/promises';
import path from 'node:path';

import { jsonEqual } from '@mavis/shared/plugin-extension';
import type { Json } from '@mavis/shared/plugin-extension';

import { KeyedOperationQueue } from '../../../infra/util/keyed-operation-queue.js';
import type { StoreLimits } from '../contracts.js';
import { ExtensionServiceError } from '../errors.js';
import { toJsonText } from '../json-value.js';
import {
  jsonBytesUnder,
  listDirNames,
  listFileNames,
  readTextIfExists,
  resolveContainedDir,
  sizeIfExists,
  writeFileAtomic,
} from './store-files.js';
import { assertPathSegments, assertStoreKey, fileStemToKey, keyToFileStem } from './store-keys.js';

/** A preview activation reads overlay → base and writes the overlay only (two.md §10.2). */
export interface StoreView {
  readonly pluginId: string;
  readonly overlaySessionId?: string;
}

export interface StoreChangeRecord {
  readonly pluginId: string;
  /** Absent for a write to the installed data every non-overlay reader sees. */
  readonly overlaySessionId?: string;
  readonly key: string;
}

const DEFAULT_STORE_LIMITS: StoreLimits = {
  maxValueBytes: 256 * 1024,
  maxPluginBytes: 8 * 1024 * 1024,
};

const VALUE = '.json';
const TOMBSTONE = '.del';

/**
 * File-backed KV under `<root>/<pluginId>/`: `data/` holds installed values, `preview/<sessionId>/`
 * the copy-on-write overlay (`.json` values, `.del` tombstones). Writes of one plugin are
 * serialized so the byte quota stays exact.
 */
export class ExtensionKvStore {
  private readonly locks = new KeyedOperationQueue();
  private readonly usage = new Map<string, number>();

  constructor(
    private readonly root: string,
    private readonly options: {
      readonly limits?: StoreLimits;
      readonly onChange?: (change: StoreChangeRecord) => void;
      /** @internal Direct-module fault-injection seam for deterministic cleanup error tests. */
      readonly removePath?: typeof rm;
    } = {},
  ) {}

  private get removePath(): typeof rm {
    return this.options.removePath ?? rm;
  }

  private get limits(): StoreLimits {
    return this.options.limits ?? DEFAULT_STORE_LIMITS;
  }

  async get(view: StoreView, key: string): Promise<Json | undefined> {
    assertStoreKey(key);
    return this.read(view, keyToFileStem(key));
  }

  async keys(view: StoreView): Promise<string[]> {
    const base = await this.dir(view.pluginId, undefined, false);
    const stems = new Set(stemsOf(await listFileNames(base), VALUE));
    if (view.overlaySessionId !== undefined) {
      const names = await listFileNames(
        await this.dir(view.pluginId, view.overlaySessionId, false),
      );
      for (const stem of stemsOf(names, VALUE)) stems.add(stem);
      for (const stem of stemsOf(names, TOMBSTONE)) stems.delete(stem);
    }
    return [...stems]
      .map(fileStemToKey)
      .filter((key): key is string => key !== undefined)
      .sort();
  }

  async set(view: StoreView, key: string, value: Json): Promise<void> {
    assertStoreKey(key);
    const text = toJsonText(value, 'store value');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > this.limits.maxValueBytes) {
      throw new ExtensionServiceError(
        'STORE_QUOTA_EXCEEDED',
        `store value exceeds ${this.limits.maxValueBytes} bytes`,
      );
    }
    const stem = keyToFileStem(key);
    await this.withLock(view.pluginId, async () => {
      const { before, dir, file, size } = await this.locate(view, stem);
      const delta = bytes - size;
      const used = await this.pluginUsage(view.pluginId);
      if (used + delta > this.limits.maxPluginBytes) {
        throw new ExtensionServiceError(
          'STORE_QUOTA_EXCEEDED',
          `plugin store exceeds ${this.limits.maxPluginBytes} bytes`,
        );
      }
      await writeFileAtomic(file, text);
      this.usage.set(view.pluginId, used + delta);
      if (view.overlaySessionId !== undefined)
        await this.removePath(path.join(dir, stem + TOMBSTONE), { force: true });
      if (!jsonEqual(before, value)) this.notify(view, key);
    });
  }

  async delete(view: StoreView, key: string): Promise<void> {
    assertStoreKey(key);
    const stem = keyToFileStem(key);
    await this.withLock(view.pluginId, async () => {
      if (view.overlaySessionId === undefined) {
        await this.deleteBase(view, stem, key);
        return;
      }
      await this.deleteOverlay(view, view.overlaySessionId, stem, key);
    });
  }

  private async deleteBase(view: StoreView, stem: string, key: string): Promise<void> {
    const baseDir = await this.dir(view.pluginId, undefined, false);
    if (!baseDir) return;
    const file = path.join(baseDir, stem + VALUE);
    const size = await sizeIfExists(file);
    if (size === undefined) return;
    const before = await this.read(view, stem);
    await this.removeJsonFile(view.pluginId, file, size);
    if (before !== undefined) this.notify(view, key);
  }

  private async deleteOverlay(
    view: StoreView,
    overlaySessionId: string,
    stem: string,
    key: string,
  ): Promise<void> {
    const baseDir = await this.dir(view.pluginId, undefined, false);
    const inBase =
      baseDir !== undefined && (await sizeIfExists(path.join(baseDir, stem + VALUE))) !== undefined;
    const existingOverlayDir = await this.dir(view.pluginId, overlaySessionId, false);
    if (!inBase && !existingOverlayDir) return;
    const before = await this.read(view, stem);
    if (inBase) {
      const dir = existingOverlayDir ?? (await this.requireDir(view.pluginId, overlaySessionId));
      // Write the tombstone before removing the overlay value so unlocked reads never resurrect base.
      await writeFileAtomic(path.join(dir, stem + TOMBSTONE), '');
      try {
        await this.removeJsonIfPresent(view.pluginId, dir, stem);
      } finally {
        if (before !== undefined) this.notify(view, key);
      }
      return;
    }
    if (existingOverlayDir) await this.removeJsonIfPresent(view.pluginId, existingOverlayDir, stem);
    if (before !== undefined) this.notify(view, key);
  }

  private async removeJsonIfPresent(pluginId: string, dir: string, stem: string): Promise<void> {
    const file = path.join(dir, stem + VALUE);
    const size = await sizeIfExists(file);
    if (size !== undefined) await this.removeJsonFile(pluginId, file, size);
  }

  private async removeJsonFile(pluginId: string, file: string, size: number): Promise<void> {
    // Usage is read before the file goes: a cold scan afterwards would not count it twice.
    const used = await this.pluginUsage(pluginId);
    await this.removePath(file, { force: true });
    this.usage.set(pluginId, used - size);
  }

  /** Whether the overlay of `sessionId` hides the installed value of `key`. */
  async shadows(pluginId: string, sessionId: string, key: string): Promise<boolean> {
    const dir = await this.dir(pluginId, sessionId, false);
    if (!dir) return false;
    const stem = keyToFileStem(key);
    for (const suffix of [VALUE, TOMBSTONE]) {
      if ((await sizeIfExists(path.join(dir, stem + suffix))) !== undefined) return true;
    }
    return false;
  }

  /**
   * Folds a session's overlay into the installed data (overlay values win, tombstones delete),
   * then drops the overlay. Every step is idempotent and the overlay goes last, so a merge a
   * crash interrupted completes when it runs again.
   */
  async mergeOverlay(pluginId: string, sessionId: string): Promise<void> {
    await this.withLock(pluginId, async () => {
      const overlay = await this.dir(pluginId, sessionId, false);
      if (!overlay) return;
      const names = await listFileNames(overlay);
      const tombstones = new Set(stemsOf(names, TOMBSTONE));
      const values = stemsOf(names, VALUE).filter((stem) => !tombstones.has(stem));
      const data = await this.requireDir(pluginId, undefined);
      const changed: string[] = [];
      let touched = false;
      try {
        for (const stem of values) {
          const outcome = await mergeOverlayValue(overlay, data, stem);
          if (outcome.wrote) touched = true;
          if (outcome.changed) changed.push(stem);
        }
        for (const stem of tombstones) {
          const target = path.join(data, stem + VALUE);
          const existed = (await sizeIfExists(target)) !== undefined;
          await this.removePath(target, { force: true });
          if (existed) {
            touched = true;
            changed.push(stem);
          }
        }
        await this.removePath(overlay, { recursive: true, force: true });
        touched = true;
      } finally {
        if (touched) this.usage.delete(pluginId);
        for (const key of new Set(changed.map(fileStemToKey))) {
          if (key !== undefined) this.notify({ pluginId }, key);
        }
      }
    });
  }

  /** Every preview overlay on disk, for startup reconciliation. */
  async listOverlays(): Promise<
    readonly { readonly pluginId: string; readonly sessionId: string }[]
  > {
    const overlays: { pluginId: string; sessionId: string }[] = [];
    for (const pluginId of await listDirNames(this.root)) {
      for (const sessionId of await listDirNames(path.join(this.root, pluginId, 'preview'))) {
        overlays.push({ pluginId, sessionId });
      }
    }
    return overlays;
  }

  async discardOverlay(pluginId: string, sessionId: string): Promise<void> {
    await this.withLock(pluginId, async () => {
      const overlay = await this.dir(pluginId, sessionId, false);
      if (overlay) await this.removePath(overlay, { recursive: true, force: true });
      this.usage.delete(pluginId);
    });
  }

  async discardSession(sessionId: string): Promise<void> {
    for (const pluginId of await listDirNames(this.root)) {
      if (await this.overlayExists(pluginId, sessionId))
        await this.discardOverlay(pluginId, sessionId);
    }
  }

  private async overlayExists(pluginId: string, sessionId: string): Promise<boolean> {
    try {
      return (await this.dir(pluginId, sessionId, false)) !== undefined;
    } catch {
      return false;
    }
  }

  private async read(view: StoreView, stem: string): Promise<Json | undefined> {
    if (view.overlaySessionId !== undefined) {
      const overlay = await this.dir(view.pluginId, view.overlaySessionId, false);
      if (overlay) {
        if ((await sizeIfExists(path.join(overlay, stem + TOMBSTONE))) !== undefined)
          return undefined;
        const text = await readTextIfExists(path.join(overlay, stem + VALUE));
        if (text !== undefined) return parse(text);
      }
    }
    const base = await this.dir(view.pluginId, undefined, false);
    const text = base ? await readTextIfExists(path.join(base, stem + VALUE)) : undefined;
    return text === undefined ? undefined : parse(text);
  }

  /** Visible value plus the writable file of `stem` in this view and its current size. */
  private async locate(view: StoreView, stem: string) {
    const before = await this.read(view, stem);
    const dir = await this.requireDir(view.pluginId, view.overlaySessionId);
    const file = path.join(dir, stem + VALUE);
    return { before, dir, file, size: (await sizeIfExists(file)) ?? 0 };
  }

  private async requireDir(pluginId: string, sessionId: string | undefined): Promise<string> {
    const dir = await this.dir(pluginId, sessionId, true);
    if (!dir) throw new ExtensionServiceError('STORE_KEY_INVALID', 'store directory unavailable');
    return dir;
  }

  private async dir(
    pluginId: string,
    sessionId: string | undefined,
    create: boolean,
  ): Promise<string | undefined> {
    assertPathSegments(pluginId, sessionId);
    const dir =
      sessionId === undefined
        ? path.join(this.root, pluginId, 'data')
        : path.join(this.root, pluginId, 'preview', sessionId);
    return resolveContainedDir({ root: this.root, namespace: pluginId, dir, create });
  }

  private async pluginUsage(pluginId: string): Promise<number> {
    const cached = this.usage.get(pluginId);
    if (cached !== undefined) return cached;
    const pluginDir = await resolveContainedDir({
      root: this.root,
      namespace: pluginId,
      dir: path.join(this.root, pluginId),
      create: false,
    });
    const total = pluginDir ? await jsonBytesUnder(pluginDir) : 0;
    this.usage.set(pluginId, total);
    return total;
  }

  private notify(view: StoreView, key: string): void {
    this.options.onChange?.({
      pluginId: view.pluginId,
      ...(view.overlaySessionId === undefined ? {} : { overlaySessionId: view.overlaySessionId }),
      key,
    });
  }

  private async withLock<T>(pluginId: string, task: () => Promise<T>): Promise<T> {
    return this.locks.run(pluginId, task);
  }
}

function stemsOf(names: readonly string[], suffix: string): string[] {
  return names.filter((name) => name.endsWith(suffix)).map((name) => name.slice(0, -suffix.length));
}

async function mergeOverlayValue(
  overlay: string,
  data: string,
  stem: string,
): Promise<{ readonly wrote: boolean; readonly changed: boolean }> {
  const text = await readTextIfExists(path.join(overlay, stem + VALUE));
  if (text === undefined) return { wrote: false, changed: false };
  const target = path.join(data, stem + VALUE);
  const prevText = await readTextIfExists(target);
  const prevVal = prevText === undefined ? undefined : parse(prevText);
  const nextVal = parse(text);
  await writeFileAtomic(target, text);
  return { wrote: true, changed: prevText === undefined || !jsonEqual(prevVal, nextVal) };
}

function parse(text: string): Json | undefined {
  try {
    return JSON.parse(text) as Json;
  } catch {
    return undefined;
  }
}
