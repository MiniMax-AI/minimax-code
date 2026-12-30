import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { canonicalHistoryRevision } from '../../../../../infra/file/canonical-history.js';

import {
  clearSnapshotScanCacheForTests,
  inspectCachedSnapshotHeadRecordsForTests,
  scanCanonicalHistoryArtifacts,
  type CanonicalHistoryScannerResult,
} from './canonical-history-scanner.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('scanCanonicalHistoryArtifacts', () => {
  it('scans generation 0 active history', async () => {
    const paths = await fixture({ active: [user('msg-user-v1-u1'), assistant('msg-a1')] });
    const result = await scanCanonicalHistoryArtifacts(paths);
    expect(result.catalog.activeGeneration).toBe(0);
    expect(result.catalog.artifacts).toHaveLength(1);
  });

  it('keeps a legacy v1 context boundary in generation 0', async () => {
    const paths = await fixture({
      active: [
        userWithMarker('msg-legacy-boundary', {
          schemaVersion: 1,
          summary: 'Earlier legacy context is unavailable.',
        }),
      ],
    });

    await expect(scanCanonicalHistoryArtifacts(paths)).resolves.toMatchObject({
      catalog: { activeGeneration: 0 },
    });
  });

  it('validates a g1/g2 reachable chain and ignores orphan snapshots', async () => {
    const g0 = [user('msg-user-v1-u1'), assistant('msg-a1')];
    const g1 = [
      userWithMarker('msg-user-v1-c1', marker(1, 0, 'zero', revision(g0))),
      user('msg-user-v1-u2'),
    ];
    const active = [
      userWithMarker('msg-user-v1-c2', marker(2, 1, 'one', revision(g1))),
      user('msg-user-v1-u3'),
    ];
    const paths = await fixture({
      active,
      snapshots: {
        'g000000000000--zero.jsonl': g0,
        'g000000000001--one.jsonl': g1,
        'g000000000099--orphan.jsonl': [assistant('msg-orphan')],
      },
    });
    const result = await scanCanonicalHistoryArtifacts(paths);
    expect(result.catalog.activeGeneration).toBe(2);
    expect(result.orphans).toContain('g000000000099--orphan.jsonl');
    expect(result.catalog.artifacts.map((artifact) => artifact.generation)).toEqual([0, 1, 2]);
  });

  it('treats a same-generation crash artifact as an orphan instead of corrupting the reachable chain', async () => {
    const g0 = [user('msg-user-v1-u1'), assistant('msg-a1')];
    const active = [
      userWithMarker('msg-user-v1-c1', marker(1, 0, 'reachable', revision(g0))),
      user('msg-user-v1-u2'),
    ];
    const paths = await fixture({
      active,
      snapshots: {
        'g000000000000--reachable.jsonl': g0,
        'g000000000000--crash-artifact.jsonl': [assistant('msg-orphan')],
      },
    });

    const result = await scanCanonicalHistoryArtifacts(paths);

    expect(result.catalog.artifacts.map((artifact) => artifact.fileName)).toContain(
      'g000000000000--reachable.jsonl',
    );
    expect(result.orphans).toEqual(['g000000000000--crash-artifact.jsonl']);
  });

  it('accepts an unchanged external user repeated across consecutive tool trims', async () => {
    const g0 = [user('msg-user-v1-u0'), assistant('msg-a0')];
    const g1 = [
      withArtifact(user('msg-user-v1-u0'), artifactMarker(1, 0, 'trim-1', revision(g0))),
      assistant('msg-a0'),
    ];
    const active = [
      withArtifact(user('msg-user-v1-u0'), artifactMarker(2, 1, 'trim-2', revision(g1))),
      assistant('msg-a0'),
    ];
    const paths = await fixture({
      active,
      snapshots: {
        'g000000000000--trim-1.jsonl': g0,
        'g000000000001--trim-2.jsonl': g1,
      },
    });
    const result = await scanCanonicalHistoryArtifacts(paths);

    expect(result.catalog.artifacts.map(({ generation }) => generation)).toEqual([0, 1, 2]);
  });

  it('fails closed when a repeated external user payload changes', async () => {
    const g0 = [user('msg-user-v1-u0')];
    const changed = {
      ...user('msg-user-v1-u0'),
      message: { role: 'user', content: 'changed', timestamp: 1 },
    };
    const paths = await fixture({
      active: [withArtifact(changed, artifactMarker(1, 0, 'trim-1', revision(g0)))],
      snapshots: { 'g000000000000--trim-1.jsonl': g0 },
    });
    await expect(scanCanonicalHistoryArtifacts(paths)).rejects.toMatchObject({
      code: 'external-user-lineage-conflict',
    });
  });

  it('fails closed when an external user disappears and later reappears', async () => {
    const g0 = [user('msg-user-v1-u0')];
    const g1 = [
      withArtifact(user('msg-user-v1-other'), artifactMarker(1, 0, 'trim-1', revision(g0))),
    ];
    const active = [
      withArtifact(user('msg-user-v1-u0'), artifactMarker(2, 1, 'trim-2', revision(g1))),
    ];
    const paths = await fixture({
      active,
      snapshots: {
        'g000000000000--trim-1.jsonl': g0,
        'g000000000001--trim-2.jsonl': g1,
      },
    });
    await expect(scanCanonicalHistoryArtifacts(paths)).rejects.toMatchObject({
      code: 'external-user-lineage-conflict',
    });
  });

  it('fails closed on malformed reachable snapshot', async () => {
    const root = await makeRoot();
    const g0 = join(root, 'snapshots', 'g000000000000--zero.jsonl');
    await writeFile(g0, '{"broken":\n', 'utf8');
    const missingRevision = `sha256:${'0'.repeat(64)}`;
    await writeFile(
      join(root, 'messages.jsonl'),
      `${JSON.stringify(userWithMarker('msg-user-v1-c1', marker(1, 0, 'zero', missingRevision)))}\n`,
      'utf8',
    );
    await expect(
      scanCanonicalHistoryArtifacts({
        activePath: join(root, 'messages.jsonl'),
        snapshotsPath: join(root, 'snapshots'),
        sessionId: 's1',
      }),
    ).rejects.toMatchObject({ code: 'malformed-jsonl' });
  });

  it('distinguishes a missing parent snapshot from a mismatched parent marker', async () => {
    const paths = await fixture({
      active: [
        userWithMarker('msg-user-v1-c1', marker(1, 0, 'missing', `sha256:${'0'.repeat(64)}`)),
      ],
    });

    await expect(scanCanonicalHistoryArtifacts(paths)).rejects.toMatchObject({
      code: 'parent-snapshot-missing',
    });
  });

  it('fails closed when an external user identity is attached to a non-user message', async () => {
    const paths = await fixture({
      active: [user('msg-internal-1'), assistant('msg-user-v1-not-a-user')],
    });
    await expect(scanCanonicalHistoryArtifacts(paths)).rejects.toMatchObject({
      code: 'external-user-lineage-conflict',
    });
  });
});

describe('scanCanonicalHistoryArtifacts snapshot cache retention', () => {
  it('strips large inline image payloads and turn_config from cached snapshot head records and reuses verifiedActive', async () => {
    clearSnapshotScanCacheForTests();
    const largeImageBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAUA'.repeat(4000);
    const g0First = {
      message_id: 'msg-user-v1-img',
      turn_id: 'turn-img',
      message: {
        role: 'user',
        timestamp: 1,
        content: [
          { type: 'text', text: 'Analyze this screenshot' },
          { type: 'image', mimeType: 'image/png', data: largeImageBase64 },
        ],
      },
      turn_config: {
        system_prompt: 'huge-system-prompt'.repeat(500),
        model: { provider: 'test', id: 'test' },
        tools: [],
      },
    };
    const g0 = [g0First, assistant('msg-a0')];
    const g1Marker = {
      ...marker(1, 0, 'img-snap', revision(g0)),
      summary: 'confidential-compaction-summary-'.repeat(200),
    };
    const g1 = [userWithMarker('msg-user-v1-c1', g1Marker), assistant('msg-a1')];
    const active = [
      userWithMarker('msg-user-v1-c2', marker(2, 1, 'second-snap', revision(g1))),
      user('msg-user-v1-u3'),
    ];
    const paths = await fixture({
      active,
      snapshots: {
        'g000000000000--img-snap.jsonl': g0,
        'g000000000001--second-snap.jsonl': g1,
      },
    });

    let activeReads = 0;
    const countingAdapter = {
      readActiveStrict: async () => {
        activeReads += 1;
        return active as never[];
      },
    } as never;

    const firstScan = await scanCanonicalHistoryArtifacts(paths, countingAdapter, {
      collectEntries: true,
      verifiedActive: active as never[],
    });
    expect(activeReads).toBe(0);
    expect(firstScan.catalog.activeGeneration).toBe(2);

    const cachedHeads = inspectCachedSnapshotHeadRecordsForTests();
    expect(cachedHeads).toHaveLength(2);
    for (const headGroup of cachedHeads) {
      const serialized = JSON.stringify(headGroup);
      expect(serialized).not.toContain(largeImageBase64.slice(0, 64));
      expect(serialized).not.toContain('huge-system-prompt');
      expect(serialized).not.toContain('confidential-compaction-summary-');
      expect(serialized.length).toBeLessThan(600);
    }

    // Second scan hits stat-keyed snapshot cache and still verifies lineage accurately.
    const secondScan = await scanCanonicalHistoryArtifacts(paths, countingAdapter, {
      collectEntries: true,
      verifiedActive: active as never[],
    });
    expect(secondScan.catalog).toEqual(firstScan.catalog);
    expect(secondScan.snapshotEntries).toEqual(firstScan.snapshotEntries);
  });

  it('detects cross-generation payload conflicts on historical dotted msg-user-v1-* user identities', async () => {
    clearSnapshotScanCacheForTests();
    const g0 = [user('msg-user-v1-legacy.1'), assistant('msg-a0')];
    const changedDotted = {
      ...user('msg-user-v1-legacy.1'),
      message: { role: 'user', content: 'tampered across compaction', timestamp: 1 },
    };
    const paths = await fixture({
      active: [withArtifact(changedDotted, artifactMarker(1, 0, 'trim-dotted', revision(g0)))],
      snapshots: { 'g000000000000--trim-dotted.jsonl': g0 },
    });

    await expect(scanCanonicalHistoryArtifacts(paths)).rejects.toMatchObject({
      code: 'external-user-lineage-conflict',
    });
  });
});

type Paths = { activePath: string; snapshotsPath: string; sessionId: string };
async function fixture(input: {
  active: unknown[];
  snapshots?: Record<string, unknown[]>;
}): Promise<Paths> {
  const root = await makeRoot();
  await writeFile(
    join(root, 'messages.jsonl'),
    `${input.active.map((value) => JSON.stringify(value)).join('\n')}\n`,
    'utf8',
  );
  for (const [name, records] of Object.entries(input.snapshots ?? {}))
    await writeFile(
      join(root, 'snapshots', name),
      `${records.map((value) => JSON.stringify(value)).join('\n')}\n`,
      'utf8',
    );
  return {
    activePath: join(root, 'messages.jsonl'),
    snapshotsPath: join(root, 'snapshots'),
    sessionId: 's1',
  };
}
async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'history-scanner-'));
  tempDirs.push(root);
  await (await import('node:fs/promises')).mkdir(join(root, 'snapshots'));
  return root;
}
function envelope(id: string, role: string, extra: Record<string, unknown> = {}) {
  return {
    message_id: id,
    turn_id: id,
    message: {
      role,
      timestamp: 1,
      ...(role === 'user' ? { content: 'hello' } : { content: [] }),
      ...extra,
    },
    ...(role === 'user'
      ? { turn_config: { system_prompt: '', model: { provider: 'test', id: 'test' }, tools: [] } }
      : {}),
  };
}
function user(id: string) {
  return envelope(id, 'user');
}
function userWithMarker(id: string, archonCompaction: unknown) {
  return envelope(id, 'user', { archonCompaction });
}
function assistant(id: string) {
  return envelope(id, 'assistant');
}
function withArtifact<T extends object>(record: T, historyArtifact: unknown) {
  return { ...record, history_artifact: historyArtifact };
}
function artifactMarker(
  generation: number,
  parentGeneration: number,
  compactionId: string,
  parentRevision: string,
) {
  return {
    schemaVersion: 1,
    generation,
    producedBy: 'tool_trim',
    parentSnapshot: { generation: parentGeneration, compactionId, revision: parentRevision },
  };
}
function marker(
  generation: number,
  parentGeneration: number,
  compactionId: string,
  parentRevision: string,
) {
  return {
    schemaVersion: 2,
    summary: 'summary',
    generation,
    parentSnapshot: { generation: parentGeneration, compactionId, revision: parentRevision },
  };
}
function revision(records: unknown[]) {
  return canonicalHistoryRevision(records as never[]);
}

type Result = CanonicalHistoryScannerResult;
void (null as unknown as Result);
