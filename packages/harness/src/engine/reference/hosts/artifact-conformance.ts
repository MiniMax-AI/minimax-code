import type { ArtifactStore } from '../../contracts.js';
import {
  expectRejects,
  expectSame,
  expectTrue,
  type ConformanceCase,
} from '../conformance-case.js';

/** A Host artifact store as seen by the conformance suite; one fresh subject per case. */
export interface ArtifactStoreConformanceSubject {
  readonly store: ArtifactStore;
  /** Allocates a new Session the store serves and returns its id. */
  createSession(): Promise<string>;
  /** Text of the tool output artifact at `reference`. */
  readText(reference: string): Promise<string>;
  /** Base64 data of the image artifact at `reference`. */
  readImage(reference: string): Promise<string>;
}

type ArtifactCase = ConformanceCase<ArtifactStoreConformanceSubject>;

const UNKNOWN_SESSION = 'conformance-unknown-session';
const OUTPUT = 'first line of a long tool output\nsecond line\n';
const PNG_SIGNATURE = 'iVBORw0KGgo=';

function textInput(sessionId: string, text = OUTPUT, toolCallId = 'call-1') {
  return {
    sessionId,
    toolCallId,
    turnId: 'turn-1',
    toolName: 'bash',
    text,
    originalBytes: new TextEncoder().encode(text).length,
    sensitive: false,
  };
}

function imageInput(sessionId: string) {
  return {
    sessionId,
    toolCallId: 'call-image',
    toolName: 'screenshot',
    data: PNG_SIGNATURE,
    mimeType: 'image/png',
  };
}

async function writeText(
  subject: ArtifactStoreConformanceSubject,
  input: ReturnType<typeof textInput>,
): Promise<string> {
  const { reference } = await subject.store.write(input);
  expectTrue(reference.length > 0, 'a written artifact has a reference');
  return reference;
}

const readsBack: ArtifactCase = {
  name: 'reads a tool output back from its reference',
  run: async (subject) => {
    const sessionId = await subject.createSession();
    const reference = await writeText(subject, textInput(sessionId));
    expectSame(await subject.readText(reference), OUTPUT, 'artifact text');
  },
};

const stableReference: ArtifactCase = {
  name: 'keeps one reference for the same result',
  run: async (subject) => {
    const sessionId = await subject.createSession();
    const first = await writeText(subject, textInput(sessionId));
    const second = await writeText(subject, textInput(sessionId));
    expectSame(second, first, 'reference of a rewritten result');
  },
};

const keepsEarlier: ArtifactCase = {
  name: 'keeps an earlier artifact when the content changes',
  run: async (subject) => {
    const sessionId = await subject.createSession();
    const first = await writeText(subject, textInput(sessionId));
    const changed = `${OUTPUT}third line\n`;
    const second = await writeText(subject, textInput(sessionId, changed));
    expectTrue(first !== second, 'new content gets a new reference');
    expectSame(await subject.readText(first), OUTPUT, 'earlier artifact text');
    expectSame(await subject.readText(second), changed, 'later artifact text');
  },
};

const separatesSessions: ArtifactCase = {
  name: 'keeps each Session in its own directories',
  run: async (subject) => {
    const first = await subject.createSession();
    const second = await subject.createSession();
    const firstReference = await writeText(subject, textInput(first));
    const secondReference = await writeText(subject, textInput(second));
    expectTrue(firstReference !== secondReference, 'Sessions get distinct references');
    const [firstFiles, secondFiles] = await Promise.all([
      subject.store.resolveEarlierFiles(first),
      subject.store.resolveEarlierFiles(second),
    ]);
    expectTrue(firstFiles.toolOutputs !== secondFiles.toolOutputs, 'distinct tool-output dirs');
    if (firstFiles.snapshots !== undefined) {
      expectTrue(firstFiles.snapshots !== secondFiles.snapshots, 'distinct snapshot dirs');
    }
  },
};

const images: ArtifactCase = {
  name: 'stores an image and keeps its reference',
  run: async (subject) => {
    const sessionId = await subject.createSession();
    const first = await subject.store.writeImage(imageInput(sessionId));
    const second = await subject.store.writeImage(imageInput(sessionId));
    expectTrue(first.reference.length > 0, 'an image artifact has a reference');
    expectSame(second.reference, first.reference, 'reference of a rewritten image');
    expectSame(await subject.readImage(first.reference), PNG_SIGNATURE, 'image data');
  },
};

const earlierFiles: ArtifactCase = {
  name: 'names the directories a compaction summary points back to',
  run: async (subject) => {
    const sessionId = await subject.createSession();
    const text = await writeText(subject, textInput(sessionId));
    const image = await subject.store.writeImage(imageInput(sessionId));
    const { snapshots, toolOutputs } = await subject.store.resolveEarlierFiles(sessionId);
    expectTrue(toolOutputs.length > 0, 'the tool-output directory is non-empty');
    if (snapshots !== undefined) {
      expectTrue(snapshots.length > 0, 'the snapshot directory is non-empty');
      expectTrue(snapshots !== toolOutputs, 'snapshots and tool outputs are separate');
    }
    expectTrue(text.startsWith(toolOutputs), 'a tool output lives under toolOutputs');
    expectTrue(image.reference.startsWith(toolOutputs), 'an image lives under toolOutputs');
  },
};

const unknownSession: ArtifactCase = {
  name: 'refuses a Session it does not hold',
  run: async (subject) => {
    await expectRejects(async () => subject.store.write(textInput(UNKNOWN_SESSION)), 'write');
    await expectRejects(
      async () => subject.store.writeImage(imageInput(UNKNOWN_SESSION)),
      'writeImage',
    );
    await expectRejects(
      () => subject.store.resolveEarlierFiles(UNKNOWN_SESSION),
      'resolveEarlierFiles',
    );
  },
};

/** Session-owned artifact storage as tool-result archiving and compaction use it. */
export const artifactStoreConformanceCases: readonly ArtifactCase[] = Object.freeze([
  readsBack,
  stableReference,
  keepsEarlier,
  separatesSessions,
  images,
  earlierFiles,
  unknownSession,
]);
