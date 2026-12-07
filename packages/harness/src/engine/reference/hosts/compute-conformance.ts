import type { ComputeEnvironment } from '../../../compute/contracts.js';
import {
  expectRejects,
  expectSame,
  expectTrue,
  type ConformanceCase,
} from '../conformance-case.js';

/** A Host compute as seen by the conformance suite; one fresh subject per case. */
export interface ComputeEnvironmentConformanceSubject {
  readonly compute: ComputeEnvironment;
  /**
   * Stores `data` where the compute's file system reads it and returns that
   * path. Called only when `capabilities.fileSystem` is true.
   */
  seedFile(name: string, data: Uint8Array): Promise<string>;
  /** A path the compute's file system does not hold. */
  readonly missingPath: string;
}

type ComputeCase = ConformanceCase<ComputeEnvironmentConformanceSubject>;

const KINDS: ReadonlySet<string> = new Set(['cloud-sandbox', 'local-machine', 'none']);
const NETWORKS: ReadonlySet<string> = new Set(['unrestricted', 'policy', 'none']);
const BYTES = Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

function nonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

function hasFileSystem(subject: ComputeEnvironmentConformanceSubject): boolean {
  return subject.compute.capabilities.fileSystem;
}

async function read(
  subject: ComputeEnvironmentConformanceSubject,
  path: string,
  range?: { readonly offset: number; readonly length?: number },
): Promise<readonly number[]> {
  const fs = subject.compute.fs;
  if (!fs) throw new TypeError('A compute with a file system must provide fs.');
  return Array.from(await fs.readFile(path, range ? { range } : undefined));
}

const identity: ComputeCase = {
  name: 'names its kind, identity and workspace layout',
  run: async ({ compute }) => {
    expectTrue(KINDS.has(compute.kind), `kind is a compute kind: ${compute.kind}`);
    expectTrue(nonEmpty(compute.id), 'id is a non-empty string');
    expectTrue(nonEmpty(compute.workspace.root), 'workspace.root is a non-empty string');
    expectTrue(nonEmpty(compute.workspace.stateDir), 'workspace.stateDir is a non-empty string');
  },
};

const members: ComputeCase = {
  name: 'provides exactly the members its capabilities declare',
  run: async ({ compute }) => {
    const declared = compute.capabilities;
    expectSame(
      {
        fileSystem: compute.fs !== undefined,
        shell: compute.process !== undefined,
        backgroundProcess: typeof compute.process?.spawnBackground === 'function',
        transfer: compute.transfer !== undefined,
      },
      {
        fileSystem: declared.fileSystem,
        shell: declared.shell,
        backgroundProcess: declared.backgroundProcess,
        transfer: declared.transfer,
      },
      'members',
    );
    expectTrue(NETWORKS.has(declared.network), `network is a policy: ${declared.network}`);
    expectTrue(
      compute.kind !== 'none' || !(declared.fileSystem || declared.shell || declared.transfer),
      'a compute of kind none provides no file system, shell or transfer',
    );
  },
};

const invocationEnd: ComputeCase = {
  name: 'ends one invocation after another',
  run: async ({ compute }) => {
    await compute.onInvocationEnd();
    await compute.onInvocationEnd();
  },
};

const wholeFile: ComputeCase = {
  name: 'reads a whole file back',
  appliesTo: hasFileSystem,
  run: async (subject) => {
    const path = await subject.seedFile('whole.bin', BYTES);
    expectSame(await read(subject, path), Array.from(BYTES), 'whole file');
  },
};

const byteRange: ComputeCase = {
  name: 'reads a byte range, and from an offset to the end',
  appliesTo: hasFileSystem,
  run: async (subject) => {
    const path = await subject.seedFile('range.bin', BYTES);
    expectSame(await read(subject, path, { offset: 2, length: 3 }), [2, 3, 4], 'bounded range');
    expectSame(await read(subject, path, { offset: 7 }), [7, 8, 9], 'open range');
  },
};

const clampedRange: ComputeCase = {
  name: 'stops a range at the end of the file',
  appliesTo: hasFileSystem,
  run: async (subject) => {
    const path = await subject.seedFile('clamp.bin', BYTES);
    expectSame(await read(subject, path, { offset: 8, length: 5 }), [8, 9], 'range past the end');
    expectSame(await read(subject, path, { offset: 20, length: 2 }), [], 'range after the end');
  },
};

const missingFile: ComputeCase = {
  name: 'rejects reading a file it does not hold',
  appliesTo: hasFileSystem,
  run: async (subject) => {
    await expectRejects(() => read(subject, subject.missingPath), 'missing file');
  },
};

/** What harness core relies on: capability-consistent members and `fs.readFile`. */
export const computeEnvironmentConformanceCases: readonly ComputeCase[] = Object.freeze([
  identity,
  members,
  invocationEnd,
  wholeFile,
  byteRange,
  clampedRange,
  missingFile,
]);
