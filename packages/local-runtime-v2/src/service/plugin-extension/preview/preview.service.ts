import path from 'node:path';

import { KeyedOperationQueue } from '../../../infra/util/keyed-operation-queue.js';
import {
  createExtensionDiagnostic,
  type ExtensionDiagnostic,
  type ExtensionErrorCode,
} from '../sdk/diagnostics.js';

import type { ExtensionStreamEvent } from '../contracts.js';
import type {
  ExtensionActivation,
  ExtensionPluginNames,
  ExtensionSessionOverlay,
  ExtensionValidation,
  PreviewOutcome,
  PreviewReload,
  PreviewRequest,
  ValidateExtensionRequest,
  ValidatedArtifact,
} from './contracts.js';
import { artifactActivationFields } from './activations.js';
import type { PreviewBindingService } from './binding.service.js';
import {
  inspectPhysicalDirectory,
  type ExtensionDevDirectories,
} from '../workspace/dev-directory.js';
import type { ExtensionActivations } from './activations.js';

export interface PreviewServiceDeps {
  readonly validate: (request: ValidateExtensionRequest) => Promise<ExtensionValidation>;
  /** Digest of a dev directory as its snapshot would have it. */
  readonly sourceDigest: (sourceDir: string) => Promise<string>;
  /** Digest of an existing snapshot, recomputed from disk. */
  readonly snapshotDigest: (root: string) => Promise<string>;
  /** What `validate` would stamp as `compilerFingerprint` now (esbuild, options, SDK). */
  readonly compilerFingerprint: () => Promise<string>;
  /**
   * Loads the activation's revision and runs its `register`; a diagnostic means it failed and
   * the live revision must stay.
   */
  readonly prepare: (activation: ExtensionActivation) => Promise<ExtensionDiagnostic | undefined>;
  readonly bindings: PreviewBindingService;
  readonly activations: ExtensionActivations;
  readonly devDirectories: ExtensionDevDirectories;
  readonly names: ExtensionPluginNames;
  readonly emit: (event: ExtensionStreamEvent) => void;
  readonly nowMs: () => number;
  /** The plugin system's session overlay: the preview's own Skills and MCP servers. */
  readonly overlay: ExtensionSessionOverlay;
  /** Overlay findings of an activation (e.g. an MCP server that did not list its tools). */
  readonly onOverlayFindings?: (
    activation: ExtensionActivation,
    findings: readonly string[],
  ) => void;
  /**
   * Rewrites the source directory's editor types (`.minimax-plugin/types/`) once a preview is
   * live. They are outside the digest, so the write never causes a turn-end reload.
   */
  readonly refreshEditorTypes?: (sourceDir: string) => Promise<unknown>;
  /** The refresh outcome of a live revision: the failure message, or undefined once it worked. */
  readonly onEditorTypes?: (activation: ExtensionActivation, failure: string | undefined) => void;
  /** Reconciles a committed preview through the installed tier when that digest was installed concurrently. */
  readonly onConcurrentInstall?: (
    sessionId: string,
    pluginId: string,
    artifactDigest: string,
  ) => Promise<void>;
}

/**
 * `preview` ①–④ (two.md §10.2): snapshot and static scan without running code, then activation of
 * exactly the candidate that was bound. The user's approval is the `extension` tool's `preview`
 * permission, checked before the tool runs: once this service is called the preview is allowed,
 * and later changes, including new bundled MCP servers, reload like an installed plugin's.
 */
export class ExtensionPreviewService {
  /** Previews between `validate` and their record; their candidate is held by nothing yet. */
  private inFlight = 0;
  /**
   * Bumped when a session is deleted: an operation that started under an older epoch is
   * cancelled at its next async boundary, so it cannot re-create the session's preview.
   */
  private readonly sessionEpochs = new Map<string, number>();
  /**
   * One lane per (session, plugin): its preview, reload, restore, withdraw cleanup and installed
   * yield run whole, one after another, in the order they arrived.
   */
  private readonly lanes = new KeyedOperationQueue();
  /** In-memory admission token per `(sessionId, pluginId)` for the candidate currently activating in the lane. */
  private readonly inFlightCandidates = new Map<string, symbol>();
  /** Committed candidate packages per `(sessionId, pluginId)` so cancelled commits can restore the live overlay. */
  private readonly livePackages = new Map<string, ValidatedArtifact['package']>();
  /** Serializes `.pointers` writes per `sessionId` so `deleteSession` cannot race with an in-flight pointer write. */
  private readonly pointerLanes = new KeyedOperationQueue();

  constructor(private readonly deps: PreviewServiceDeps) {}

  async preview(request: PreviewRequest): Promise<PreviewOutcome> {
    const { sessionId, pluginId } = request;
    // Taken before the lane: a session deleted while this waits cancels it on admission.
    const epoch = this.epochOf(sessionId);
    const installedAtStart = this.deps.activations.installedOf(pluginId)?.artifactDigest;
    const outcome = await this.holding(() =>
      this.inLane(sessionId, pluginId, () => this.previewNow(request, epoch)),
    );
    if (outcome.status === 'activated') {
      await this.notifyConcurrentInstall({
        sessionId,
        pluginId,
        committedDigest: outcome.activation.artifactDigest,
        installedAtStart,
        epoch,
      });
    }
    return outcome;
  }

  private async previewNow(request: PreviewRequest, epoch: number): Promise<PreviewOutcome> {
    const { sessionId, pluginId } = request;
    if (this.epochOf(sessionId) !== epoch) return sessionDeleted();
    const reserved = await this.checkName(pluginId);
    if (reserved) return reserved;
    const resolved = await this.resolvePreviewSource(sessionId, pluginId, request.sourcePath);
    if (!resolved.ok) return resolved.outcome;
    const { sourceDir } = resolved;
    const validation = await this.deps.validate({ pluginId, sourceDir });
    if (this.epochOf(sessionId) !== epoch) return sessionDeleted();
    if (!validation.artifact) {
      return { status: 'invalid', errors: validation.errors, warnings: validation.warnings };
    }
    const { artifact, warnings } = validation;
    return this.activate(
      sessionId,
      {
        sourceDir,
        artifact,
        warnings,
        ...(request.sourcePath !== undefined ? { pointerTarget: sourceDir } : {}),
      },
      epoch,
    );
  }

  private async resolvePreviewSource(
    sessionId: string,
    pluginId: string,
    sourcePath: string | undefined,
  ): Promise<
    | { readonly ok: true; readonly sourceDir: string }
    | { readonly ok: false; readonly outcome: PreviewOutcome }
  > {
    if (sourcePath !== undefined) {
      const invalid = await checkPreviewSourcePath(sourcePath);
      if (invalid) return { ok: false, outcome: invalid };
      return { ok: true, sourceDir: path.resolve(sourcePath) };
    }
    const sourceDir =
      (await this.deps.devDirectories.source(sessionId, pluginId)) ??
      this.deps.devDirectories.directory(sessionId, pluginId);
    return { ok: true, sourceDir };
  }

  /** Turn end: every preview of the session whose source changed validates and activates again. */
  async reloadSession(sessionId: string): Promise<readonly PreviewReload[]> {
    const epoch = this.epochOf(sessionId);
    const results: PreviewReload[] = [];
    for (const { pluginId } of this.deps.activations.previewsOf(sessionId)) {
      if (this.epochOf(sessionId) !== epoch) break;
      const installedAtStart = this.deps.activations.installedOf(pluginId)?.artifactDigest;
      const step = await this.holding(() =>
        this.inLane(sessionId, pluginId, () => this.reloadOne(sessionId, pluginId, epoch)),
      );
      if (step?.committedDigest) {
        await this.notifyConcurrentInstall({
          sessionId,
          pluginId,
          committedDigest: step.committedDigest,
          installedAtStart,
          epoch,
        });
      }
      if (step) results.push(step.reload);
    }
    return results;
  }

  /** Runtime start / resume: a session's preview record, not yet installed, re-enters. */
  async restore(sessionId: string, pluginId: string): Promise<void> {
    const epoch = this.epochOf(sessionId);
    const installedAtStart = this.deps.activations.installedOf(pluginId)?.artifactDigest;
    const committedDigest = await this.holding(() =>
      this.inLane(sessionId, pluginId, () => this.restoreNow(sessionId, pluginId, epoch)),
    );
    await this.notifyConcurrentInstall({
      sessionId,
      pluginId,
      committedDigest,
      installedAtStart,
      epoch,
    });
  }

  private async restoreNow(
    sessionId: string,
    pluginId: string,
    epoch: number,
  ): Promise<string | undefined> {
    if (this.epochOf(sessionId) !== epoch) return undefined;
    const reserved = await this.checkName(pluginId);
    if (reserved) {
      this.deps.bindings.unbind(sessionId, pluginId);
      return undefined;
    }
    const sourceDir = await this.deps.devDirectories.source(sessionId, pluginId);
    if (!this.previewing(sessionId, pluginId) || !sourceDir) return undefined;
    const validation = await this.deps.validate({ pluginId, sourceDir });
    if (!validation.artifact || this.epochOf(sessionId) !== epoch) return undefined;
    if (!this.previewing(sessionId, pluginId)) return undefined;
    const { artifact, warnings } = validation;
    const outcome = await this.activate(sessionId, { sourceDir, artifact, warnings }, epoch);
    return outcome.status === 'activated' ? outcome.activation.artifactDigest : undefined;
  }

  /**
   * The `extension withdraw` action: the session stops previewing the plugin now. Its overlay
   * (bundled MCP servers) and module leave the session and its entries disappear; dev files and
   * store overlay stay, so a later `preview` activates it again.
   * Returns false when the session had no live preview of it when called.
   */
  async withdraw(sessionId: string, pluginId: string): Promise<boolean> {
    const active = this.deps.activations.preview(sessionId, pluginId) !== undefined;
    // Without its record the preview is not restored on resume, and the operation running in the
    // lane is refused at its next check instead of publishing.
    this.inFlightCandidates.delete(this.slotKey(sessionId, pluginId));
    this.deps.bindings.unbind(sessionId, pluginId);
    await this.inLane(sessionId, pluginId, async () => {
      // An operation queued before the withdrawal may have bound again meanwhile.
      this.inFlightCandidates.delete(this.slotKey(sessionId, pluginId));
      this.deps.bindings.unbind(sessionId, pluginId);
      await this.yieldNow(sessionId, pluginId);
    });
    return active;
  }

  /**
   * The installed tier reconciled it: the preview record is consumed and the preview leaves the
   * session overlay. With `expectedDigest` (the binding the reconcile decided on) it yields only
   * if the session is still bound to it once its turn in the lane comes: a preview or reload ahead
   * of it that bound another version stays live. The record goes in the same lane step, so a later
   * uninstall, disable or upgrade (the installed digest no longer matching) leaves nothing for the
   * next runtime start to restore.
   */
  async yieldToInstalled(
    sessionId: string,
    pluginId: string,
    expectedDigest?: string,
    beforeYield?: () => Promise<void>,
  ): Promise<void> {
    const epoch = this.epochOf(sessionId);
    await this.inLane(sessionId, pluginId, async () => {
      if (!this.canYieldToInstalled(sessionId, pluginId, expectedDigest, epoch)) return;
      await beforeYield?.();
      if (!this.canYieldToInstalled(sessionId, pluginId, expectedDigest, epoch)) return;
      this.deps.bindings.unbind(sessionId, pluginId);
      await this.yieldNow(sessionId, pluginId);
    });
  }

  private canYieldToInstalled(
    sessionId: string,
    pluginId: string,
    expectedDigest: string | undefined,
    epoch: number,
  ): boolean {
    if (this.epochOf(sessionId) !== epoch) return false;
    if (expectedDigest === undefined) return true;
    return this.deps.bindings.find(sessionId, pluginId)?.boundDigest === expectedDigest;
  }

  /** Clears a leftover workspace pointer only when no preview is active or bound in the lane. */
  async resetInactivePointer(sessionId: string, pluginId: string): Promise<void> {
    const epoch = this.epochOf(sessionId);
    await this.inLane(sessionId, pluginId, () =>
      this.pointerLanes.run(sessionId, async () => {
        if (this.epochOf(sessionId) !== epoch) return;
        if (this.previewing(sessionId, pluginId)) return;
        if (this.deps.activations.preview(sessionId, pluginId)) return;
        await this.deps.devDirectories.clearPointer(sessionId, pluginId);
      }),
    );
  }

  /** Not re-entrant into the lane: callers already hold it. */
  private async yieldNow(sessionId: string, pluginId: string): Promise<void> {
    this.livePackages.delete(this.slotKey(sessionId, pluginId));
    if (this.deps.activations.removePreview(sessionId, pluginId)) {
      this.deps.emit({ type: 'entries-changed', pluginId, sessionId });
      try {
        await this.deps.overlay.remove(sessionId, pluginId);
      } catch {
        // The overlay goes with the session at the latest; withdrawing never fails on it.
      }
    }
  }

  /** Candidate snapshots the session's preview records hold. */
  candidateRootsOf(sessionId: string): readonly string[] {
    return this.deps.activations.previewsOf(sessionId).map((activation) => activation.root);
  }

  /**
   * Of `roots`, the candidates nothing holds any more: no preview record, and no preview in
   * flight that may still bind the same content-addressed snapshot.
   */
  unheldCandidateRoots(roots: readonly string[]): readonly string[] {
    if (this.inFlight > 0) return [];
    const held = new Set(this.deps.activations.allPreviews().map((activation) => activation.root));
    return [...new Set(roots)].filter((root) => !held.has(root));
  }

  async deleteSession(sessionId: string): Promise<void> {
    // In-flight previews of the session stop at their next async boundary.
    this.sessionEpochs.set(sessionId, this.epochOf(sessionId) + 1);
    const prefix = `${sessionId}\0`;
    for (const key of [...this.inFlightCandidates.keys()]) {
      if (key.startsWith(prefix)) this.inFlightCandidates.delete(key);
    }
    for (const { pluginId } of this.deps.activations.previewsOf(sessionId)) {
      this.livePackages.delete(this.slotKey(sessionId, pluginId));
    }
    this.deps.activations.removeSession(sessionId);
    await this.pointerLanes.run(sessionId, async () => undefined);
    try {
      await this.deps.overlay.deleteSession(sessionId);
    } catch {
      // Session cleanup continues with the extension's own records.
    }
  }

  private async reloadOne(
    sessionId: string,
    pluginId: string,
    epoch: number,
  ): Promise<{ readonly reload: PreviewReload; readonly committedDigest?: string } | undefined> {
    if (this.epochOf(sessionId) !== epoch) return undefined;
    // Read in the lane: an operation ahead of this one may have replaced or withdrawn it.
    const current = this.deps.activations.preview(sessionId, pluginId);
    if (!current || (await this.withdrawIfReserved(sessionId, pluginId))) return undefined;
    const sourceDir = await this.reloadableSource(sessionId, pluginId, current);
    if (!sourceDir) return undefined;
    const kept = { status: 'kept', pluginId, artifactDigest: current.artifactDigest } as const;
    const validation = await this.deps.validate({ pluginId, sourceDir });
    if (this.epochOf(sessionId) !== epoch) return undefined;
    if (!validation.artifact) return { reload: { ...kept, diagnostics: validation.errors } };
    if (!this.previewing(sessionId, pluginId)) return undefined;
    const { artifact, warnings } = validation;
    const outcome = await this.activate(sessionId, { sourceDir, artifact, warnings }, epoch);
    if (outcome.status !== 'activated') {
      return { reload: { ...kept, diagnostics: refusalDiagnostics(outcome) } };
    }
    return {
      reload: { status: 'reloaded', pluginId },
      committedDigest: outcome.activation.artifactDigest,
    };
  }

  private async reloadableSource(
    sessionId: string,
    pluginId: string,
    current: ExtensionActivation,
  ): Promise<string | undefined> {
    const sourceDir = await this.deps.devDirectories.source(sessionId, pluginId);
    if (!this.previewing(sessionId, pluginId) || !sourceDir) return undefined;
    return (await this.changed(sourceDir, current)) ? sourceDir : undefined;
  }

  private async withdrawIfReserved(sessionId: string, pluginId: string): Promise<boolean> {
    if (!(await this.checkName(pluginId))) return false;
    this.deps.bindings.unbind(sessionId, pluginId);
    await this.yieldNow(sessionId, pluginId);
    return true;
  }

  /**
   * Same bytes built the same way: nothing to reload (also right after a successful `preview`).
   * An unreadable source is not reloaded either.
   */
  private async changed(sourceDir: string, current: ExtensionActivation): Promise<boolean> {
    try {
      const [digest, fingerprint] = await Promise.all([
        this.deps.sourceDigest(sourceDir),
        this.deps.compilerFingerprint(),
      ]);
      return digest !== current.artifactDigest || fingerprint !== current.compilerFingerprint;
    } catch {
      return false;
    }
  }

  /**
   * ④: only the candidate the session's record binds may activate, and only if its bytes still
   * match the validated snapshot (`EXTENSION_CANDIDATE_DRIFTED`). It runs inside the plugin's
   * lane, so a newer preview or reload waits for it and replaces it afterwards. A `withdraw`
   * unbinds at once and cancels it: the binding is checked again before the overlay is entered
   * and in the same tick as the commit, and a cancelled operation releases only the overlay it
   * entered itself, announces nothing and returns refused. Its module loads and `register` runs
   * before the record is replaced (R10); if that throws, the live revision stays bound and
   * running and nothing is announced. A session deleted since `epoch` cancels it after every
   * async step, releasing an overlay it already entered.
   */
  private async activate(
    sessionId: string,
    validated: {
      readonly sourceDir: string;
      readonly artifact: ValidatedArtifact;
      readonly warnings: readonly ExtensionDiagnostic[];
      readonly pointerTarget?: string;
    },
    epoch: number,
  ): Promise<PreviewOutcome> {
    const { sourceDir, artifact, warnings, pointerTarget } = validated;
    const slotKey = this.slotKey(sessionId, artifact.pluginId);
    const token = Symbol(artifact.digest);
    this.inFlightCandidates.set(slotKey, token);
    try {
      const driftRefusal = await this.verifyBoundSnapshot(sessionId, artifact, token, epoch);
      if (driftRefusal) return driftRefusal;
      const activation: ExtensionActivation = {
        pluginId: artifact.pluginId,
        tier: 'preview',
        source: 'LOCAL_PREVIEW',
        sessionId,
        artifactDigest: artifact.digest,
        ...artifactActivationFields(artifact),
        activatedAt: this.deps.nowMs(),
      };
      const failure = await this.deps.prepare(activation);
      if (this.epochOf(sessionId) !== epoch) return sessionDeleted();
      if (failure) return { status: 'invalid', errors: [failure], warnings };
      if (!this.isCandidateAdmitted(sessionId, artifact.pluginId, token)) {
        return refused('EXTENSION_CANDIDATE_DRIFTED', 'the candidate is not the one bound');
      }
      // Skills and MCP servers enter first, so the first render can already reach them.
      const findings = await this.enterOverlay(activation, artifact);
      const outcome = await this.commit(sessionId, activation, {
        artifact,
        findings,
        warnings,
        epoch,
        token,
        ...(pointerTarget !== undefined ? { pointerTarget } : {}),
      });
      if (outcome.status === 'activated') {
        await this.refreshEditorTypes(activation, sourceDir);
      }
      return outcome;
    } finally {
      if (this.inFlightCandidates.get(slotKey) === token) {
        this.inFlightCandidates.delete(slotKey);
      }
    }
  }

  private async notifyConcurrentInstall(input: {
    readonly sessionId: string;
    readonly pluginId: string;
    readonly committedDigest: string | undefined;
    readonly installedAtStart: string | undefined;
    readonly epoch: number;
  }): Promise<void> {
    const { sessionId, pluginId, committedDigest, installedAtStart, epoch } = input;
    const { onConcurrentInstall } = this.deps;
    if (
      !committedDigest ||
      !onConcurrentInstall ||
      this.epochOf(sessionId) !== epoch ||
      installedAtStart === committedDigest
    ) {
      return;
    }
    if (this.deps.activations.installedOf(pluginId)?.artifactDigest !== committedDigest) {
      return;
    }
    await onConcurrentInstall(sessionId, pluginId, committedDigest);
  }

  private isCandidateAdmitted(sessionId: string, pluginId: string, token: symbol): boolean {
    return this.inFlightCandidates.get(this.slotKey(sessionId, pluginId)) === token;
  }

  private async verifyBoundSnapshot(
    sessionId: string,
    artifact: ValidatedArtifact,
    token: symbol,
    epoch: number,
  ): Promise<PreviewOutcome | undefined> {
    const admittedBefore = this.isCandidateAdmitted(sessionId, artifact.pluginId, token);
    let onDisk: string | undefined;
    try {
      onDisk = await this.deps.snapshotDigest(artifact.candidateRoot);
    } catch {
      onDisk = undefined;
    }
    if (this.epochOf(sessionId) !== epoch) return sessionDeleted();
    const stillAdmitted = this.isCandidateAdmitted(sessionId, artifact.pluginId, token);
    if (!admittedBefore || !stillAdmitted || onDisk !== artifact.digest) {
      return refused('EXTENSION_CANDIDATE_DRIFTED', 'the candidate is not the one bound');
    }
    return undefined;
  }

  private slotKey(sessionId: string, pluginId: string): string {
    return `${sessionId}\0${pluginId}`;
  }

  /** Cancellation is best-effort; a failed commit reports these errors alongside its own. */
  private async restoreLiveOverlay(
    sessionId: string,
    pluginId: string,
  ): Promise<readonly unknown[]> {
    try {
      const live = this.deps.activations.preview(sessionId, pluginId);
      const pkg = this.livePackages.get(this.slotKey(sessionId, pluginId));
      const bound = this.deps.bindings.find(sessionId, pluginId)?.boundDigest;
      if (live && pkg && bound === live.artifactDigest) {
        await this.deps.overlay.put({
          sessionId,
          pluginName: pluginId,
          candidate: pkg,
          contentDigest: live.artifactDigest,
        });
      } else {
        await this.deps.overlay.remove(sessionId, pluginId);
      }
      return [];
    } catch (error) {
      try {
        await this.deps.overlay.remove(sessionId, pluginId);
      } catch (removeError) {
        return [error, removeError];
      }
      return [error];
    }
  }

  /** Dev-directory previews only: an installed package is never written to. */
  private async refreshEditorTypes(
    activation: ExtensionActivation,
    sourceDir: string,
  ): Promise<void> {
    if (!this.deps.refreshEditorTypes) return;
    let failure: string | undefined;
    try {
      await this.deps.refreshEditorTypes(sourceDir);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    this.deps.onEditorTypes?.(activation, failure);
  }

  /**
   * The cancellation check and the commit share one synchronous tick (after any workspace pointer
   * write has settled). A withdrawn operation removes only its own plugin's overlay: the lane keeps
   * every later operation of the plugin behind it.
   */
  private async commit(
    sessionId: string,
    activation: ExtensionActivation,
    entered: {
      readonly artifact: ValidatedArtifact;
      readonly findings: readonly string[];
      readonly warnings: readonly ExtensionDiagnostic[];
      readonly epoch: number;
      readonly token: symbol;
      readonly pointerTarget?: string;
    },
  ): Promise<PreviewOutcome> {
    if (entered.pointerTarget === undefined) {
      return this.publishActivationIfCurrent(sessionId, activation, entered);
    }
    return this.commitWithWorkspacePointer(sessionId, activation, {
      ...entered,
      pointerTarget: entered.pointerTarget,
    });
  }

  private async publishActivationIfCurrent(
    sessionId: string,
    activation: ExtensionActivation,
    entered: {
      readonly artifact: ValidatedArtifact;
      readonly findings: readonly string[];
      readonly warnings: readonly ExtensionDiagnostic[];
      readonly epoch: number;
      readonly token: symbol;
    },
    pointerRollback?: { readonly previousPointer: string | undefined },
  ): Promise<PreviewOutcome> {
    if (this.epochOf(sessionId) !== entered.epoch) {
      await this.releaseOverlay(sessionId);
      return sessionDeleted();
    }
    if (!this.isCandidateAdmitted(sessionId, activation.pluginId, entered.token)) {
      await this.restoreLiveOverlay(sessionId, activation.pluginId);
      return refused('EXTENSION_CANDIDATE_DRIFTED', 'the candidate is not the one bound');
    }
    // Same tick as the epoch + admission checks above: persist binding and publish synchronously.
    try {
      this.deps.bindings.bind(sessionId, activation.pluginId, activation.artifactDigest);
    } catch (error) {
      return this.failPreviewCommit(sessionId, activation.pluginId, error, pointerRollback);
    }
    this.livePackages.set(this.slotKey(sessionId, activation.pluginId), entered.artifact.package);
    this.deps.activations.putPreview(activation);
    this.notifyCommittedActivation(sessionId, activation, entered.findings);
    return { status: 'activated', activation, warnings: entered.warnings };
  }

  private notifyCommittedActivation(
    sessionId: string,
    activation: ExtensionActivation,
    findings: readonly string[],
  ): void {
    if (findings.length > 0) {
      try {
        this.deps.onOverlayFindings?.(activation, findings);
      } catch {
        // Post-commit findings reporting is best-effort; committed state must not roll back.
      }
    }
    try {
      this.deps.emit({ type: 'entries-changed', pluginId: activation.pluginId, sessionId });
    } catch {
      // Post-commit event emission is best-effort; committed state must not roll back.
    }
  }

  private async commitWithWorkspacePointer(
    sessionId: string,
    activation: ExtensionActivation,
    entered: {
      readonly artifact: ValidatedArtifact;
      readonly findings: readonly string[];
      readonly warnings: readonly ExtensionDiagnostic[];
      readonly epoch: number;
      readonly token: symbol;
      readonly pointerTarget: string;
    },
  ): Promise<PreviewOutcome> {
    const { pointerTarget, epoch, token } = entered;
    return this.pointerLanes.run(sessionId, async () => {
      if (this.epochOf(sessionId) !== epoch) {
        await this.releaseOverlay(sessionId);
        return sessionDeleted();
      }
      if (!this.isCandidateAdmitted(sessionId, activation.pluginId, token)) {
        await this.restoreLiveOverlay(sessionId, activation.pluginId);
        return refused('EXTENSION_CANDIDATE_DRIFTED', 'the candidate is not the one bound');
      }
      let previousPointer: string | undefined;
      try {
        previousPointer = await this.deps.devDirectories.readCommittedPointer(
          sessionId,
          activation.pluginId,
        );
        await this.deps.devDirectories.pointTo(sessionId, activation.pluginId, pointerTarget);
      } catch (error) {
        return this.failWorkspacePointerWrite(sessionId, activation, { epoch, error });
      }
      return this.publishAfterPointerWrite(sessionId, activation, entered, previousPointer);
    });
  }

  private async failWorkspacePointerWrite(
    sessionId: string,
    activation: ExtensionActivation,
    failure: {
      readonly epoch: number;
      readonly error: unknown;
    },
  ): Promise<PreviewOutcome> {
    if (this.epochOf(sessionId) !== failure.epoch) {
      await this.deps.devDirectories.deleteSession(sessionId);
      await this.releaseOverlay(sessionId);
      return sessionDeleted();
    }
    return this.failPreviewCommit(sessionId, activation.pluginId, failure.error);
  }

  private async failPreviewCommit(
    sessionId: string,
    pluginId: string,
    error: unknown,
    pointerRollback?: { readonly previousPointer: string | undefined },
  ): Promise<never> {
    const errors = [error];
    if (pointerRollback) {
      try {
        await this.rollbackCommittedPointer(sessionId, pluginId, pointerRollback.previousPointer);
      } catch (rollbackError) {
        errors.push(rollbackError);
      }
    }
    errors.push(...(await this.restoreLiveOverlay(sessionId, pluginId)));
    if (errors.length === 1) throw error;
    throw new AggregateError(errors, error instanceof Error ? error.message : String(error));
  }

  private async publishAfterPointerWrite(
    sessionId: string,
    activation: ExtensionActivation,
    entered: {
      readonly artifact: ValidatedArtifact;
      readonly findings: readonly string[];
      readonly warnings: readonly ExtensionDiagnostic[];
      readonly epoch: number;
      readonly token: symbol;
    },
    previousPointer: string | undefined,
  ): Promise<PreviewOutcome> {
    if (this.epochOf(sessionId) !== entered.epoch) {
      await this.deps.devDirectories.deleteSession(sessionId);
      await this.releaseOverlay(sessionId);
      return sessionDeleted();
    }
    if (this.isCandidateAdmitted(sessionId, activation.pluginId, entered.token)) {
      return this.publishActivationIfCurrent(sessionId, activation, entered, { previousPointer });
    }
    await this.restoreLiveOverlay(sessionId, activation.pluginId);
    await this.rollbackCommittedPointer(sessionId, activation.pluginId, previousPointer);
    if (this.epochOf(sessionId) !== entered.epoch) {
      await this.deps.devDirectories.deleteSession(sessionId);
      return sessionDeleted();
    }
    return refused('EXTENSION_CANDIDATE_DRIFTED', 'the candidate is not the one bound');
  }

  private async rollbackCommittedPointer(
    sessionId: string,
    pluginId: string,
    previousPointer: string | undefined,
  ): Promise<void> {
    if (previousPointer !== undefined) {
      await this.deps.devDirectories.pointTo(sessionId, pluginId, previousPointer);
    } else {
      await this.deps.devDirectories.clearPointer(sessionId, pluginId);
    }
  }

  /**
   * The overlay enters the package `validate` read, so it starts exactly the servers this
   * candidate declares, the same way the plugin system starts an installed plugin's. A failed overlay does not undo the activation; its findings are kept for `inspect`.
   */
  private async enterOverlay(
    activation: ExtensionActivation,
    artifact: ValidatedArtifact,
  ): Promise<readonly string[]> {
    const { sessionId } = activation;
    if (!sessionId) return [];
    try {
      const findings = await this.deps.overlay.put({
        sessionId,
        pluginName: activation.pluginId,
        candidate: artifact.package,
        contentDigest: artifact.digest,
      });
      return findings.map((finding) =>
        finding.capabilityName ? `${finding.code} (${finding.capabilityName})` : finding.code,
      );
    } catch (error) {
      return [`PLUGIN_OVERLAY_FAILED: ${error instanceof Error ? error.message : 'unknown'}`];
    }
  }

  /** Drops the MCP generation a preview of a since-deleted session opened. */
  private async releaseOverlay(sessionId: string): Promise<void> {
    try {
      await this.deps.overlay.deleteSession(sessionId);
    } catch {
      // The session's overlay is gone with the session at the latest.
    }
  }

  private async inLane<T>(sessionId: string, pluginId: string, run: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([sessionId, pluginId]);
    return this.lanes.run(key, run);
  }

  private async holding<T>(run: () => Promise<T>): Promise<T> {
    this.inFlight += 1;
    try {
      return await run();
    } finally {
      this.inFlight -= 1;
    }
  }

  private async checkName(pluginId: string): Promise<PreviewOutcome | undefined> {
    try {
      await this.deps.names.assertPreviewNameAvailable(pluginId);
      return undefined;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'EXTENSION_NAME_RESERVED') {
        return refused('EXTENSION_NAME_RESERVED', pluginId);
      }
      throw error;
    }
  }

  private previewing(sessionId: string, pluginId: string): boolean {
    return this.deps.bindings.find(sessionId, pluginId) !== undefined;
  }

  private epochOf(sessionId: string): number {
    return this.sessionEpochs.get(sessionId) ?? 0;
  }
}

function refused(code: ExtensionErrorCode, detail: string): PreviewOutcome {
  return { status: 'refused', diagnostic: createExtensionDiagnostic(code, { detail }) };
}

function sessionDeleted(): PreviewOutcome {
  return refused('EXTENSION_CANDIDATE_DRIFTED', 'the session was deleted during the preview');
}

function refusalDiagnostics(outcome: PreviewOutcome): readonly ExtensionDiagnostic[] {
  if (outcome.status === 'refused') return [outcome.diagnostic];
  return outcome.status === 'invalid' ? outcome.errors : [];
}

async function checkPreviewSourcePath(sourcePath: string): Promise<PreviewOutcome | undefined> {
  if (!path.isAbsolute(sourcePath)) {
    return {
      status: 'invalid',
      errors: [
        createExtensionDiagnostic('HOOK_MODULES_INVALID', {
          detail: 'sourcePath must be an absolute directory path',
        }),
      ],
      warnings: [],
    };
  }
  const status = await inspectPhysicalDirectory(sourcePath);
  if (status === 'ok') return undefined;
  if (status === 'symlink') {
    return {
      status: 'invalid',
      errors: [
        createExtensionDiagnostic('EXTENSION_IMPORT_FORBIDDEN', {
          detail: 'SYMLINK_NOT_ALLOWED: extension root is a symlink',
        }),
      ],
      warnings: [],
    };
  }
  return {
    status: 'invalid',
    errors: [
      createExtensionDiagnostic('HOOK_MODULES_INVALID', {
        detail:
          status === 'missing'
            ? 'extension source directory not found'
            : 'extension source path is not a directory',
      }),
    ],
    warnings: [],
  };
}
