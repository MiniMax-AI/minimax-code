import type { ArtifactStore } from '../../contracts.js';

type EarlierFiles = Awaited<ReturnType<ArtifactStore['resolveEarlierFiles']>>;

export interface InMemoryArtifactStore {
  readonly store: ArtifactStore;
  /** Allocates an empty Session; the store refuses every other Session. */
  createSession(sessionId: string): void;
  /** Text of a tool output artifact. */
  readText(reference: string): string;
  /** Base64 data of an image artifact. */
  readImage(reference: string): string;
}

interface SessionArtifacts {
  readonly references: Map<string, string>;
}

const ROOT = '/in-memory-artifacts';

/**
 * Artifacts held in memory, one directory per Session. A reference is stable
 * for the same call and content, so a re-projected result keeps its path; new
 * content gets a new reference and never replaces an earlier artifact.
 */
export function createInMemoryArtifactStore(): InMemoryArtifactStore {
  const sessions = new Map<string, SessionArtifacts>();
  const texts = new Map<string, string>();
  const images = new Map<string, string>();
  const directories = (sessionId: string): EarlierFiles => ({
    snapshots: `${ROOT}/${sessionId}/snapshots`,
    toolOutputs: `${ROOT}/${sessionId}/tool-outputs`,
  });
  const allocate = (sessionId: string, key: string, extension: 'txt' | 'image'): string => {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const existing = session.references.get(key);
    if (existing) return existing;
    const reference = `${directories(sessionId).toolOutputs}/${String(session.references.size + 1)}.${extension}`;
    session.references.set(key, reference);
    return reference;
  };
  return {
    store: {
      write: async (input) => {
        const reference = allocate(input.sessionId, callKey('txt', input, input.text), 'txt');
        texts.set(reference, input.text);
        return {
          reference,
          metadata: { artifact_kind: 'tool_output', sensitive: input.sensitive },
        };
      },
      writeImage: async (input) => {
        const reference = allocate(input.sessionId, callKey('image', input, input.data), 'image');
        images.set(reference, input.data);
        return { reference };
      },
      resolveEarlierFiles: async (sessionId) => {
        if (!sessions.has(sessionId)) throw new Error(`Session not found: ${sessionId}`);
        return directories(sessionId);
      },
    },
    createSession: (sessionId) => {
      if (sessions.has(sessionId)) throw new Error(`Session already exists: ${sessionId}`);
      sessions.set(sessionId, { references: new Map() });
    },
    readText: (reference) => stored(texts, reference),
    readImage: (reference) => stored(images, reference),
  };
}

function callKey(
  kind: string,
  input: { readonly toolCallId: string; readonly toolName: string },
  content: string,
): string {
  return JSON.stringify([kind, input.toolCallId, input.toolName, content]);
}

function stored(artifacts: ReadonlyMap<string, string>, reference: string): string {
  const content = artifacts.get(reference);
  if (content === undefined) throw new Error(`No artifact at ${reference}`);
  return content;
}
