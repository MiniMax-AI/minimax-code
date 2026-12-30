import type { PreviewKeptReload } from '../contracts.js';

interface RevisionFindings {
  readonly artifactDigest: string;
  overlay?: readonly string[];
  keptReload?: PreviewKeptReload;
  editorTypes?: string;
}

/**
 * Findings about a live preview revision that no `preview` answer carried: Skills / MCP servers
 * that did not enter the session, the turn-end reload that kept the revision, and editor types
 * that could not be refreshed. Nothing is
 * posted to the session; `inspect` reads them for the live revision only.
 */
export class ExtensionPreviewFindings {
  private readonly revisions = new Map<string, RevisionFindings>();

  overlay(
    sessionId: string,
    pluginId: string,
    artifactDigest: string,
    findings: readonly string[],
  ): void {
    this.revision(sessionId, pluginId, artifactDigest).overlay = findings;
  }

  keptReload(
    sessionId: string,
    pluginId: string,
    artifactDigest: string,
    reload: PreviewKeptReload,
  ): void {
    this.revision(sessionId, pluginId, artifactDigest).keptReload = reload;
  }

  /** `undefined` clears an earlier failure of the same revision. */
  editorTypes(
    sessionId: string,
    pluginId: string,
    artifactDigest: string,
    failure: string | undefined,
  ): void {
    this.revision(sessionId, pluginId, artifactDigest).editorTypes = failure;
  }

  report(
    sessionId: string,
    pluginId: string,
    artifactDigest: string,
  ): Omit<RevisionFindings, 'artifactDigest'> | undefined {
    const found = this.revisions.get(revisionKey(sessionId, pluginId));
    if (found?.artifactDigest !== artifactDigest) return undefined;
    return {
      ...(found.overlay ? { overlay: found.overlay } : {}),
      ...(found.keptReload ? { keptReload: found.keptReload } : {}),
      ...(found.editorTypes ? { editorTypes: found.editorTypes } : {}),
    };
  }

  deleteSession(sessionId: string): void {
    for (const key of [...this.revisions.keys()]) {
      if ((JSON.parse(key) as [string, string])[0] === sessionId) this.revisions.delete(key);
    }
  }

  /** A new revision replaces the findings of the previous one. */
  private revision(sessionId: string, pluginId: string, artifactDigest: string): RevisionFindings {
    const key = revisionKey(sessionId, pluginId);
    const found = this.revisions.get(key);
    if (found?.artifactDigest === artifactDigest) return found;
    const fresh: RevisionFindings = { artifactDigest };
    this.revisions.set(key, fresh);
    return fresh;
  }
}

function revisionKey(sessionId: string, pluginId: string): string {
  return JSON.stringify([sessionId, pluginId]);
}
