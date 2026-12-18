/**
 * Tests for the read→edit line-number bridge:
 * a model that copies `     2→foo` from line-numbered read output into
 * edit.oldText must not dead-end on "oldText not found", while numeric
 * TSV columns (`42\tAlice`), non-consecutive numbers, duplicate matches,
 * full-file `replace_all`, and write failures must never be misclassified
 * as `read` line-number prefixes or retried.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { ToolExecutionContext } from '@mavis/agent-core/tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CoreEditTool,
  type CoreToolFs,
  type CoreToolHost,
  type CoreToolStats,
} from '../../src/core-tools/index.js';
import { LocalEditTool, LocalReadTool } from '../../src/desktop/local-pi-tools.js';
import type { LocalRuntimeToolContext } from '../../src/desktop/types.js';
import { readPluginHookCompatibleToolResponse } from '../../src/plugin-hooks/vendor-tool-response.js';
import {
  executeEditWithLineNumberRetry,
  normalizeEditsForLineNumberRetry,
} from '../../src/shared/edit-line-number-retry.js';
import {
  addLineNumbers,
  stripLineNumberPrefixesFromBlock,
} from '../../src/shared/read-postprocess.js';

const SESSION_CTX = {
  sessionId: 'sess-test',
  turnId: 'turn-test',
} satisfies LocalRuntimeToolContext;

const CORE_CTX = {
  sessionId: 'sess-core',
  turnId: 'turn-core',
} satisfies ToolExecutionContext;

const MEM_ROOT = '/mem/workspace';

function countedMemoryHost(
  seed: Record<string, string>,
  opts: { failWriteWith?: Error } = {},
): {
  host: CoreToolHost;
  files: Map<string, Buffer>;
  counts: { reads: number; writes: number };
} {
  const files = new Map(
    Object.entries(seed).map(([name, text]) => [posix.join(MEM_ROOT, name), Buffer.from(text)]),
  );
  const dirs = new Set<string>([MEM_ROOT]);
  const counts = { reads: 0, writes: 0 };

  const enoent = (path: string): NodeJS.ErrnoException =>
    Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), { code: 'ENOENT' });

  const stats = (size: number, kind: 'file' | 'dir'): CoreToolStats => ({
    size,
    mtimeMs: 0,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    isFIFO: () => false,
    isSocket: () => false,
    isBlockDevice: () => false,
  });

  const fs: CoreToolFs = {
    access: async (path) => {
      if (!files.has(path) && !dirs.has(path)) throw enoent(path);
    },
    open: async (path) => {
      const data = files.get(path);
      if (!data) throw enoent(path);
      return {
        read: async (buffer, offset, length, position) => ({
          bytesRead: data.copy(buffer, offset, position, position + length),
        }),
        close: async () => undefined,
      };
    },
    readFile: async (path) => {
      counts.reads += 1;
      const data = files.get(path);
      if (!data) throw enoent(path);
      return data;
    },
    realpath: async (path) => {
      if (!files.has(path) && !dirs.has(path)) throw enoent(path);
      return path;
    },
    stat: async (path) => {
      if (dirs.has(path)) return stats(0, 'dir');
      const data = files.get(path);
      if (!data) throw enoent(path);
      return stats(data.length, 'file');
    },
    writeFile: async (path, data) => {
      counts.writes += 1;
      if (opts.failWriteWith) throw opts.failWriteWith;
      if (!dirs.has(posix.dirname(path))) throw enoent(path);
      files.set(path, Buffer.from(data));
    },
    mkdir: async (path) => {
      for (let dir = path; dir !== '/'; dir = posix.dirname(dir)) dirs.add(dir);
    },
  };

  return {
    host: {
      fs,
      runRg: async () => {
        throw new Error('rg unused');
      },
      homedir: () => undefined,
    },
    files,
    counts,
  };
}

describe('stripLineNumberPrefixesFromBlock', () => {
  it('strips blocks matching addLineNumbers (6-wide padded, 6→7 digit boundary, 7+ digits)', () => {
    expect(stripLineNumberPrefixesFromBlock('     2→foo')).toBe('foo');
    expect(stripLineNumberPrefixesFromBlock('     2→foo\n     3→bar')).toBe('foo\nbar');
    expect(stripLineNumberPrefixesFromBlock('999999→a\n1000000→b')).toBe('a\nb');
    expect(stripLineNumberPrefixesFromBlock('1234567→x\n1234568→y')).toBe('x\ny');
  });

  it('preserves numbered empty lines, trailing newlines, and CRLF content', () => {
    expect(stripLineNumberPrefixesFromBlock('     2→foo\n     3→\n     4→bar')).toBe('foo\n\nbar');
    expect(stripLineNumberPrefixesFromBlock('     2→foo\n')).toBe('foo\n');
    expect(stripLineNumberPrefixesFromBlock(addLineNumbers('a\r\nb\r\n'))).toBe('a\r\nb\r\n');
  });

  it('rejects TSV numeric columns, misaligned padding, non-consecutive numbers, and partial blocks', () => {
    expect(stripLineNumberPrefixesFromBlock('12\tfoo')).toBeNull();
    expect(stripLineNumberPrefixesFromBlock('42\tAlice\n')).toBeNull();
    expect(stripLineNumberPrefixesFromBlock('     42\tAlice')).toBeNull();
    expect(stripLineNumberPrefixesFromBlock('2→foo')).toBeNull();
    expect(stripLineNumberPrefixesFromBlock('  2→foo')).toBeNull();
    expect(stripLineNumberPrefixesFromBlock('     0→foo')).toBeNull();
    expect(stripLineNumberPrefixesFromBlock('000001→foo')).toBeNull();
    expect(stripLineNumberPrefixesFromBlock('     2→foo\n     4→bar')).toBeNull();
    expect(stripLineNumberPrefixesFromBlock('     2→foo\n\n     4→bar')).toBeNull();
    expect(stripLineNumberPrefixesFromBlock('     2→foo\nplain line')).toBeNull();
    expect(stripLineNumberPrefixesFromBlock('foo')).toBeNull();
    expect(stripLineNumberPrefixesFromBlock('')).toBeNull();
    expect(stripLineNumberPrefixesFromBlock('\n')).toBeNull();
    expect(
      stripLineNumberPrefixesFromBlock(
        `${Number.MAX_SAFE_INTEGER}→a\n${Number.MAX_SAFE_INTEGER + 1}→b`,
      ),
    ).toBeNull();
  });
});

describe('normalizeEditsForLineNumberRetry', () => {
  it('strips oldText and numbered newText for a single edit', () => {
    expect(
      normalizeEditsForLineNumberRetry([
        { oldText: '     2→const x = 1;', newText: '     2→const x = 2;' },
      ]),
    ).toEqual([{ oldText: 'const x = 1;', newText: 'const x = 2;' }]);
  });

  it('preserves plain TSV newText when oldText carries read line numbers', () => {
    expect(
      normalizeEditsForLineNumberRetry([
        { oldText: addLineNumbers('42\tAlice'), newText: '42\tBob' },
      ]),
    ).toEqual([{ oldText: '42\tAlice', newText: '42\tBob' }]);
  });

  it('returns null when oldText is unnumbered (even if newText is numbered) or edits.length !== 1', () => {
    expect(
      normalizeEditsForLineNumberRetry([{ oldText: '42\tAlice', newText: '42\tBob' }]),
    ).toBeNull();
    expect(
      normalizeEditsForLineNumberRetry([{ oldText: 'plain', newText: '     2→numbered' }]),
    ).toBeNull();
    expect(
      normalizeEditsForLineNumberRetry([{ oldText: '     1→', newText: 'replacement' }]),
    ).toBeNull();
    expect(
      normalizeEditsForLineNumberRetry([
        { oldText: '     1→a', newText: 'A' },
        { oldText: '     2→b', newText: 'B' },
      ]),
    ).toBeNull();
  });
});

describe('CoreEditTool TSV and retry guards over counted CoreToolFs', () => {
  it('does not strip TSV numeric IDs on mismatch: 1 read, 0 writes, ID 43 untouched', async () => {
    const { host, files, counts } = countedMemoryHost({ 'records.tsv': '43\tAlice\n' });
    const tool = new CoreEditTool(MEM_ROOT, host);

    await expect(
      tool.execute(CORE_CTX, {
        file_path: 'records.tsv',
        old_string: '42\tAlice',
        new_string: '42\tBob',
        replace_all: false,
      }),
    ).rejects.toThrow(/Could not find the exact text in records\.tsv\./);

    expect(counts).toEqual({ reads: 1, writes: 0 });
    expect(files.get(`${MEM_ROOT}/records.tsv`)?.toString('utf8')).toBe('43\tAlice\n');
  });

  it('preserves TSV numeric ID in plain new_string when old_string came from addLineNumbers: 2 reads, 1 write', async () => {
    const { host, files, counts } = countedMemoryHost({ 'records.tsv': '42\tAlice\n' });
    const tool = new CoreEditTool(MEM_ROOT, host);

    const result = await tool.execute(CORE_CTX, {
      file_path: 'records.tsv',
      old_string: addLineNumbers('42\tAlice'),
      new_string: '42\tBob',
      replace_all: false,
    });

    expect(result.details?.line_number_prefixes_stripped).toBe(true);
    expect(counts).toEqual({ reads: 2, writes: 1 });
    expect(files.get(`${MEM_ROOT}/records.tsv`)?.toString('utf8')).toBe('42\tBob\n');
    expect(readPluginHookCompatibleToolResponse(result)).toMatchObject({
      oldString: '42\tAlice',
      newString: '42\tBob',
    });
  });

  it('edits plain TSV directly on exact match: 1 read, 1 write, no retry marker', async () => {
    const { host, files, counts } = countedMemoryHost({ 'records.tsv': '42\tAlice\n' });
    const tool = new CoreEditTool(MEM_ROOT, host);

    const result = await tool.execute(CORE_CTX, {
      file_path: 'records.tsv',
      old_string: '42\tAlice',
      new_string: '42\tBob',
      replace_all: false,
    });

    expect(result.details?.line_number_prefixes_stripped).toBeUndefined();
    expect(counts).toEqual({ reads: 1, writes: 1 });
    expect(files.get(`${MEM_ROOT}/records.tsv`)?.toString('utf8')).toBe('42\tBob\n');
  });

  it('strips display line numbers from both old_string and new_string on TSV rows', async () => {
    const { host, files, counts } = countedMemoryHost({ 'records.tsv': '42\tAlice\n' });
    const tool = new CoreEditTool(MEM_ROOT, host);

    const result = await tool.execute(CORE_CTX, {
      file_path: 'records.tsv',
      old_string: addLineNumbers('42\tAlice'),
      new_string: addLineNumbers('42\tBob'),
      replace_all: false,
    });

    expect(result.details?.line_number_prefixes_stripped).toBe(true);
    expect(counts).toEqual({ reads: 2, writes: 1 });
    expect(files.get(`${MEM_ROOT}/records.tsv`)?.toString('utf8')).toBe('42\tBob\n');
  });

  it('does not retry duplicate matches on line-numbered file content: 1 read, 0 writes', async () => {
    const { host, files, counts } = countedMemoryHost({
      'dup.txt': '     1→dup\n     1→dup\n',
    });
    const tool = new CoreEditTool(MEM_ROOT, host);

    await expect(
      tool.execute(CORE_CTX, {
        file_path: 'dup.txt',
        old_string: '     1→dup',
        new_string: '     1→fixed',
      }),
    ).rejects.toThrow(/Found 2 occurrences of the text/);

    expect(counts).toEqual({ reads: 1, writes: 0 });
    expect(files.get(`${MEM_ROOT}/dup.txt`)?.toString('utf8')).toBe('     1→dup\n     1→dup\n');
  });

  it('does not retry write failures even when old_string is line-numbered: 1 read, 1 failed write', async () => {
    const writeErr = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    const { host, counts } = countedMemoryHost(
      { 'readonly.txt': '     1→locked\nlocked\n' },
      { failWriteWith: writeErr },
    );
    const tool = new CoreEditTool(MEM_ROOT, host);

    await expect(
      tool.execute(CORE_CTX, {
        file_path: 'readonly.txt',
        old_string: '     1→locked',
        new_string: '     1→unlocked',
      }),
    ).rejects.toThrow('EACCES: permission denied');

    expect(counts).toEqual({ reads: 1, writes: 1 });
  });

  it('skips retry when replacedCount is set (full-file replace_all edit)', async () => {
    const execute = vi
      .fn()
      .mockRejectedValue(
        new Error(
          'Could not find the exact text in /mem/workspace/numbered.txt. The old text must match exactly including all whitespace and newlines.',
        ),
      );
    const fakeTool = { execute } as unknown as AgentTool;

    await expect(
      executeEditWithLineNumberRetry(fakeTool, {
        path: '/mem/workspace/numbered.txt',
        edits: [{ oldText: '     1→alpha\n     2→beta\n', newText: '     1→ALPHA\n     2→beta\n' }],
        replacedCount: 1,
      }),
    ).rejects.toThrow(/Could not find the exact text/);

    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('LocalEditTool read→edit retry on disk (real pi edit engine)', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'edit-retry-'));
  });
  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('recovers when oldText was copied verbatim from line-numbered read output', async () => {
    const target = join(workspace, 'app.ts');
    await writeFile(target, 'const a = 1;\nconst RETRIES = 3;\nconst b = 2;', 'utf-8');

    const readTool = new LocalReadTool(workspace);
    const readResult = await readTool.execute(SESSION_CTX, { path: target });
    const copiedLine = readResult.text.split('\n')[1];
    expect(copiedLine).toContain('→');

    const editTool = new LocalEditTool(workspace);
    const result = await editTool.execute(SESSION_CTX, {
      file_path: target,
      old_string: copiedLine,
      new_string: 'const RETRIES = 5;',
    });

    expect(result.details?.line_number_prefixes_stripped).toBe(true);
    const content = await readFile(target, 'utf-8');
    expect(content).toContain('const RETRIES = 5;');
    expect(content).not.toContain('→');
  });

  it('strips prefixes from newText too — numbered replacements must not pollute the file', async () => {
    const target = join(workspace, 'b.ts');
    await writeFile(target, 'line one\nline two', 'utf-8');

    const editTool = new LocalEditTool(workspace);
    await editTool.execute(SESSION_CTX, {
      file_path: target,
      old_string: '     2→line two',
      new_string: '     2→line TWO',
    });

    expect(await readFile(target, 'utf-8')).toBe('line one\nline TWO');
  });

  it('does not interfere with normal edits (first attempt succeeds, no retry)', async () => {
    const target = join(workspace, 'c.ts');
    await writeFile(target, 'alpha\nbeta', 'utf-8');

    const editTool = new LocalEditTool(workspace);
    const result = await editTool.execute(SESSION_CTX, {
      file_path: target,
      old_string: 'beta',
      new_string: 'BETA',
    });

    expect(result.details?.line_number_prefixes_stripped).toBeUndefined();
    expect(await readFile(target, 'utf-8')).toBe('alpha\nBETA');
  });

  it('file content that IS line-number-shaped stays exactly editable (failure-only design)', async () => {
    const target = join(workspace, 'numbered.txt');
    await writeFile(target, '     1→alpha\n     2→beta', 'utf-8');

    const editTool = new LocalEditTool(workspace);
    await editTool.execute(SESSION_CTX, {
      file_path: target,
      old_string: '     2→beta',
      new_string: '     2→BETA',
    });

    expect(await readFile(target, 'utf-8')).toBe('     1→alpha\n     2→BETA');
  });

  it('rethrows the ORIGINAL error when the stripped retry also fails', async () => {
    const target = join(workspace, 'd.ts');
    await writeFile(target, 'actual content', 'utf-8');

    const editTool = new LocalEditTool(workspace);
    await expect(
      editTool.execute(SESSION_CTX, {
        file_path: target,
        old_string: '     9→text not in the file',
        new_string: 'x',
      }),
    ).rejects.toThrow(/Could not find the exact text/);
  });

  it('protects TSV rows end-to-end through LocalEditTool on physical disk', async () => {
    const localTsv = join(workspace, 'records.tsv');
    await writeFile(localTsv, '43\tAlice\n', 'utf-8');
    const localEdit = new LocalEditTool(workspace);
    await expect(
      localEdit.execute(SESSION_CTX, {
        file_path: 'records.tsv',
        old_string: '42\tAlice',
        new_string: '42\tBob',
        replace_all: false,
      }),
    ).rejects.toThrow(/Could not find the exact text/);
    expect(await readFile(localTsv, 'utf-8')).toBe('43\tAlice\n');

    await writeFile(localTsv, '42\tAlice\n', 'utf-8');
    const res = await localEdit.execute(SESSION_CTX, {
      file_path: 'records.tsv',
      old_string: addLineNumbers('42\tAlice'),
      new_string: '42\tBob',
      replace_all: false,
    });
    expect(res.details?.line_number_prefixes_stripped).toBe(true);
    expect(await readFile(localTsv, 'utf-8')).toBe('42\tBob\n');
  });
});
