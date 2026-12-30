import type { ExtensionDiagnostic } from './sdk/diagnostics.js';
import {
  settleInBackground,
  type InstalledExtensionEntry,
  type InstalledExtensionSource,
} from '../plugin-system/index.js';
import type { PreviewBindingService } from './preview/binding.service.js';
import { activationExecutionKey, artifactActivationFields } from './preview/activations.js';
import type { ExtensionActivation, ExtensionStreamEvent } from './contracts.js';
import type { ExtensionActivations } from './preview/activations.js';
import type { ExtensionValidation, ValidateExtensionRequest } from './preview/contracts.js';
import type { ExtensionKvStore } from './storage/extension-store.js';

export interface InstalledExtensionTierDeps {
  readonly source: Pick<InstalledExtensionSource, 'current' | 'subscribe'>;
  /** preview ①②: the installed package is snapshotted, scanned and compiled like a preview. */
  readonly validate: (request: ValidateExtensionRequest) => Promise<ExtensionValidation>;
  readonly activations: ExtensionActivations;
  readonly bindings: Pick<PreviewBindingService, 'list'>;
  readonly store: Pick<ExtensionKvStore, 'mergeOverlay'>;
  /**
   * The session's preview record is consumed and its preview leaves the overlay once the
   * installed version is the one it ran; `boundDigest` is the binding this decision read,
   * rechecked where the withdrawal runs.
   */
  readonly withdrawPreview: (
    sessionId: string,
    pluginId: string,
    boundDigest: string,
    beforeWithdraw?: () => Promise<void>,
  ) => Promise<void>;
  readonly emit: (event: ExtensionStreamEvent) => void;
  readonly nowMs: () => number;
  /** Loads a revision and runs its `register`; a diagnostic means the prior record stays. */
  readonly prepare: (activation: ExtensionActivation) => Promise<ExtensionDiagnostic | undefined>;
}

/**
 * The installed tier follows the published plugin snapshot: an extension is installed when its
 * package is an effective installed Plugin, whatever its source (official marketplace, local
 * `<dataDir>/plugins/`, or a linked root), so installing, updating, disabling
 * and uninstalling all reach the host through the snapshot. Reloads run one at a time.
 *
 * After each reload it reconciles the previews: a session whose preview is bound to exactly the
 * installed version has had it installed, so its store overlay merges into the installed data and
 * the preview withdraws, deleting its record; a preview of any other version keeps overriding the
 * installed one in its session. A record is deleted only after its overlay merged, so a merge
 * that fails is retried at the next reload.
 */
export class InstalledExtensionTier {
  private queue: Promise<void> = Promise.resolve();
  private unsubscribe: (() => void) | undefined;
  /** Package identity each plugin was last validated from; a new identity validates again. */
  private readonly validated = new Map<string, string>();

  constructor(private readonly deps: InstalledExtensionTierDeps) {}

  /** Follows snapshot publications until `stop`. */
  start(): void {
    this.unsubscribe ??= this.deps.source.subscribe(() => settleInBackground(this.reload()));
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** Validates every installed package again at the next reload (their snapshots were removed). */
  reset(): void {
    this.validated.clear();
  }

  /** Brings the installed records to the snapshot and reconciles previews; resolves once done. */
  reload(): Promise<void> {
    const run = this.reloadAfter(this.queue);
    this.queue = settled(run);
    return run;
  }

  /** Reconciles one session's newly committed preview against the installed tier on the same queue. */
  reconcileSession(sessionId: string, pluginId: string, expectedDigest: string): Promise<void> {
    const run = this.reconcileSessionAfter(this.queue, sessionId, pluginId, expectedDigest);
    this.queue = settled(run);
    return run;
  }

  /** The installed version of `pluginId` every session without a preview of it runs. */
  installedDigest(pluginId: string): string | undefined {
    return this.deps.activations.installedOf(pluginId)?.artifactDigest;
  }

  private async reloadAfter(prior: Promise<void>): Promise<void> {
    await prior;
    await this.apply(this.deps.source.current());
    await this.reconcile();
  }

  private async reconcileSessionAfter(
    prior: Promise<void>,
    sessionId: string,
    pluginId: string,
    expectedDigest: string,
  ): Promise<void> {
    await prior;
    if (this.installedDigest(pluginId) !== expectedDigest) return;
    const record = this.deps.bindings
      .list()
      .find((entry) => entry.sessionId === sessionId && entry.pluginId === pluginId);
    if (record?.boundDigest !== expectedDigest) return;
    await this.reconcileBinding(record);
  }

  /**
   * A new revision that fails to compile or whose `register` throws does not replace the record
   * it would have (R10); that plugin keeps its prior record, or none, and announces nothing.
   */
  private async apply(entries: readonly InstalledExtensionEntry[]): Promise<void> {
    const next: ExtensionActivation[] = [];
    const changed = new Set<string>();
    const listed = new Set(entries.map((entry) => entry.pluginName));
    for (const entry of entries) {
      const prior = this.deps.activations.installedOf(entry.pluginName);
      const activation = (await this.replacement(entry, prior)) ?? prior;
      if (!activation) continue;
      next.push(activation);
      if (activation !== prior) changed.add(entry.pluginName);
    }
    for (const pluginId of this.validated.keys()) {
      if (!listed.has(pluginId)) this.validated.delete(pluginId);
    }
    for (const retired of this.deps.activations.replaceInstalled(next)) {
      changed.add(retired.pluginId);
    }
    for (const pluginId of changed) this.deps.emit({ type: 'entries-changed', pluginId });
  }

  /** A new registered revision of a changed package, or undefined to keep `prior`. */
  private async replacement(
    entry: InstalledExtensionEntry,
    prior: ExtensionActivation | undefined,
  ): Promise<ExtensionActivation | undefined> {
    const identity = `${entry.rootPath}\u0000${entry.packageContentDigest}`;
    if (this.validated.get(entry.pluginName) === identity) return undefined;
    this.validated.set(entry.pluginName, identity);
    const activation = await this.revision(entry);
    if (
      !activation ||
      (prior && activationExecutionKey(activation) === activationExecutionKey(prior))
    ) {
      return undefined;
    }
    try {
      return (await this.deps.prepare(activation)) ? undefined : activation;
    } catch {
      return undefined;
    }
  }

  private async revision(entry: InstalledExtensionEntry): Promise<ExtensionActivation | undefined> {
    let validation: ExtensionValidation;
    try {
      validation = await this.deps.validate({
        pluginId: entry.pluginName,
        sourceDir: entry.rootPath,
      });
    } catch {
      return undefined;
    }
    const { artifact } = validation;
    if (!artifact) return undefined;
    return {
      pluginId: artifact.pluginId,
      tier: 'installed',
      // The source its MCP servers are published under, so `mcp.call` finds its own servers.
      source: entry.source,
      artifactDigest: artifact.digest,
      ...artifactActivationFields(artifact),
      activatedAt: this.deps.nowMs(),
    };
  }

  /** Idempotent: an interrupted merge completes the next time it runs. */
  private async reconcile(): Promise<void> {
    for (const record of this.deps.bindings.list()) {
      if (record.boundDigest !== this.installedDigest(record.pluginId)) continue;
      await this.reconcileBinding(record);
    }
  }

  private async reconcileBinding(record: {
    readonly sessionId: string;
    readonly pluginId: string;
    readonly boundDigest: string;
  }): Promise<void> {
    try {
      await this.deps.withdrawPreview(
        record.sessionId,
        record.pluginId,
        record.boundDigest,
        async () => {
          await this.deps.store.mergeOverlay(record.pluginId, record.sessionId);
          if (this.installedDigest(record.pluginId) !== record.boundDigest) {
            throw new Error('installed digest changed during overlay merge');
          }
        },
      );
    } catch {
      // The next reload (or start) completes it; the other sessions still reconcile.
    }
  }
}

async function settled(work: Promise<void>): Promise<void> {
  try {
    await work;
  } catch {
    // The next reload only waits for this one to be over.
  }
}
