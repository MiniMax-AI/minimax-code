/**
 * The private-runtime prune that makes a searchable ancestor safe.
 *
 * A search root that merely *contains* `dataDir` / `~/.minimax` (a home
 * directory opened as the workspace, a drive root) passes the permission gate,
 * so grep / glob must keep ripgrep out of the private tree themselves. These
 * tests run the real ripgrep binary against a real tmpdir: what reaches the
 * model is what matters, not just the argv.
 */

import { mkdir, mkdtemp, realpath as fsRealpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CoreGlobTool } from '../../src/core-tools/glob-tool.js';
import { CoreGrepTool } from '../../src/core-tools/grep-tool.js';
import { localCoreToolHost } from '../../src/desktop/local-core-tool-host.js';
import { LocalGlobTool } from '../../src/desktop/local-glob.js';
import { LocalGrepTool } from '../../src/desktop/local-grep.js';
import {
  privateRuntimeExcludeArgs,
  resolveSearchRealpath,
} from '../../src/desktop/local-sensitive.js';
import type { LocalRuntimeToolContext } from '../../src/desktop/types.js';

const SESSION_CTX = {
  sessionId: 'sess-test',
  turnId: 'turn-test',
} satisfies LocalRuntimeToolContext;

function withForwardSlashes(text: string): string {
  return text.replaceAll('\\', '/');
}

/**
 * Determine whether `dir` lives on a case-insensitive mount (e.g. default macOS
 * APFS / Windows NTFS → `--iglob`) or a case-sensitive mount (e.g. Linux CI
 * ext4 → `--glob`).
 */
async function hostGlobFlagFor(parentDir: string, childName: string): Promise<'--glob' | '--iglob'> {
  const flipped = childName.replace(/[A-Za-z]/gu, (ch) =>
    ch >= 'a' && ch <= 'z' ? ch.toUpperCase() : ch.toLowerCase(),
  );
  if (flipped === childName) return '--glob';
  try {
    const origReal = await fsRealpath(join(parentDir, childName));
    const flippedReal = await fsRealpath(join(parentDir, flipped));
    return origReal === flippedReal ? '--iglob' : '--glob';
  } catch {
    return '--glob';
  }
}

describe('privateRuntimeExcludeArgs', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'private-runtime-args-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { force: true, recursive: true });
  });

  it('anchors a private root strictly below the search root', async () => {
    const dataDir = join(root, '.minimax');
    await mkdir(dataDir, { recursive: true });
    const flag = await hostGlobFlagFor(root, '.minimax');

    expect(await privateRuntimeExcludeArgs(root, [dataDir])).toEqual([
      `${flag}=!/.minimax`,
      `${flag}=!/.minimax/**`,
    ]);
  });

  it('keeps a nested private root path exact', async () => {
    const dataDir = join(root, 'profiles', 'dev');
    await mkdir(dataDir, { recursive: true });
    const flag = await hostGlobFlagFor(root, 'profiles/dev');

    expect(await privateRuntimeExcludeArgs(root, [dataDir])).toEqual([
      `${flag}=!/profiles/dev`,
      `${flag}=!/profiles/dev/**`,
    ]);
  });

  it('adds nothing for a search at or inside the private root', async () => {
    const dataDir = join(root, '.minimax');
    await mkdir(dataDir, { recursive: true });

    // The permission gate refuses those searches; the tool does not second-guess it.
    expect(await privateRuntimeExcludeArgs(dataDir, [dataDir])).toEqual([]);
    expect(await privateRuntimeExcludeArgs(join(dataDir, 'skills'), [dataDir])).toEqual([]);
  });

  it('adds nothing for a private root outside the search root or missing on disk', async () => {
    const project = join(root, 'project');
    const dataDir = join(root, '.minimax');
    await mkdir(project, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    expect(await privateRuntimeExcludeArgs(project, [dataDir])).toEqual([]);
    expect(await privateRuntimeExcludeArgs(root, [join(root, 'never-created')])).toEqual([]);
  });

  it('treats glob metacharacters in a real directory name as literals', async () => {
    const dataDir = join(root, 'My [Data]', '.minimax');
    await mkdir(dataDir, { recursive: true });
    const flag = await hostGlobFlagFor(root, 'My [Data]/.minimax');

    expect(await privateRuntimeExcludeArgs(root, [dataDir])).toEqual([
      `${flag}=!/My \\[Data\\]/.minimax`,
      `${flag}=!/My \\[Data\\]/.minimax/**`,
    ]);
  });

  it('finds the private root through a symlinked search root', async () => {
    const dataDir = join(root, 'real', '.minimax');
    await mkdir(dataDir, { recursive: true });
    const alias = join(root, 'alias');
    await symlink(join(root, 'real'), alias);
    const flag = await hostGlobFlagFor(join(root, 'real'), '.minimax');

    expect(await privateRuntimeExcludeArgs(alias, [dataDir])).toEqual([
      `${flag}=!/.minimax`,
      `${flag}=!/.minimax/**`,
    ]);
  });

  it('keeps the lexical exclude when the private root itself symlinks outside the search root', async () => {
    const externalVolume = await mkdtemp(join(tmpdir(), 'private-runtime-ext-'));
    try {
      const symlinkedDataDir = join(root, '.minimax');
      await symlink(externalVolume, symlinkedDataDir);
      const flag = await hostGlobFlagFor(root, '.minimax');

      expect(await privateRuntimeExcludeArgs(root, [symlinkedDataDir])).toEqual([
        `${flag}=!/.minimax`,
        `${flag}=!/.minimax/**`,
      ]);
    } finally {
      await rm(externalVolume, { force: true, recursive: true });
    }
  });

  it('uses case-sensitive --glob on case-sensitive volumes even when Data, data and dATA coexist', async () => {
    const data = join(root, 'Data');
    const existing = new Set([root, data, join(root, 'data'), join(root, 'dATA')]);
    const caseSensitiveRealpath = async (p: string) => {
      if (existing.has(p)) return p;
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    };

    expect(
      await privateRuntimeExcludeArgs(root, [data], caseSensitiveRealpath),
    ).toEqual(['--glob=!/Data', '--glob=!/Data/**']);

    const caseInsensitiveRealpath = async (p: string) => {
      if (p.toLowerCase() === root.toLowerCase()) return root;
      if (p.toLowerCase() === data.toLowerCase()) return data;
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    };

    expect(
      await privateRuntimeExcludeArgs(root, [data], caseInsensitiveRealpath),
    ).toEqual(['--iglob=!/Data', '--iglob=!/Data/**']);
  });

  it('resolves a symlinked search root + private root when native realpath fails (JS fallback)', async () => {
    const realWorkspace = join(root, 'real');
    const dataDir = join(realWorkspace, '.minimax');
    await mkdir(dataDir, { recursive: true });
    const aliasWorkspace = join(root, 'alias');
    await symlink(realWorkspace, aliasWorkspace);
    const dataAlias = join(root, 'data-link');
    await symlink(dataDir, dataAlias);
    const flag = await hostGlobFlagFor(realWorkspace, '.minimax');
    const failingNative = async () => {
      throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
    };

    expect(
      await privateRuntimeExcludeArgs(aliasWorkspace, [dataAlias], (p) =>
        resolveSearchRealpath(p, failingNative, true),
      ),
    ).toEqual([`${flag}=!/.minimax`, `${flag}=!/.minimax/**`]);
  });

  it('fails closed when a private root or search root boundary still cannot be verified', async () => {
    const aliasSearch = join(root, 'alias');
    const privateViaOtherAlias = join(root, 'other-alias', '.minimax');
    const unverifiableRealpath = async (p: string) => {
      if (p === aliasSearch) return join(root, 'real');
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    };

    await expect(
      privateRuntimeExcludeArgs(aliasSearch, [privateViaOtherAlias], unverifiableRealpath),
    ).rejects.toThrow(/Cannot verify private runtime boundary/);
  });

  it('performs zero realpath calls when no private roots are configured (cloud compute fast-path)', async () => {
    let realpathCalls = 0;
    const countingRealpath = async (p: string) => {
      realpathCalls += 1;
      return p;
    };

    expect(await privateRuntimeExcludeArgs(root, [], countingRealpath)).toEqual([]);
    expect(realpathCalls).toBe(0);
  });
});

describe('grep and glob prune the private runtime directory', () => {
  let root: string;
  let dataDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'private-runtime-search-'));
    dataDir = join(root, '.minimax');
    await mkdir(join(dataDir, 'auth'), { recursive: true });
    await mkdir(join(dataDir, 'v2', 'sessions'), { recursive: true });
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'app.ts'), 'export const needle = 1;\n');
    await writeFile(join(dataDir, 'config.yaml'), 'needle: synthetic-secret\n');
    await writeFile(join(dataDir, 'auth', 'token.json'), '{"needle":"synthetic-token"}\n');
    await writeFile(join(dataDir, 'v2', 'sessions', 'history.jsonl'), '{"needle":1}\n');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { force: true, recursive: true });
  });

  const searchRoots = () => ({ privateRuntimeRoots: [dataDir] });

  it('grep never returns a match from the private runtime tree', async () => {
    const result = await new LocalGrepTool(root, searchRoots()).execute(
      SESSION_CTX,
      { pattern: 'needle', literal: true, output_mode: 'content' } as never,
    );

    expect(withForwardSlashes(result.text)).toContain('src/app.ts');
    expect(result.text).not.toContain('.minimax');
    expect(result.text).not.toContain('synthetic-secret');
    expect(result.text).not.toContain('synthetic-token');
  });

  it('glob never lists a file from the private runtime tree', async () => {
    const result = await new LocalGlobTool(root, searchRoots()).execute(SESSION_CTX, {
      pattern: '**/*',
    } as never);

    expect(withForwardSlashes(result.text)).toContain('src/app.ts');
    expect(result.text).not.toContain('.minimax');
    expect(result.text).not.toContain('config.yaml');
    expect(result.text).not.toContain('token.json');
  });

  it('leaves a project-local .minimax directory searchable', async () => {
    const projectData = join(root, 'packages', 'app', '.minimax', 'skills');
    await mkdir(projectData, { recursive: true });
    await writeFile(join(projectData, 'SKILL.md'), 'needle\n');

    const result = await new LocalGrepTool(root, searchRoots()).execute(SESSION_CTX, {
      pattern: 'needle',
      literal: true,
    } as never);

    // Only the configured runtime root is pruned — by its own path, not by name.
    expect(withForwardSlashes(result.text)).toContain('packages/app/.minimax/skills/SKILL.md');
    expect(withForwardSlashes(result.text)).not.toContain('.minimax/config.yaml');
  });

  it('keeps searching a directory the runtime hands the Agent inside its own tree', async () => {
    const skills = join(dataDir, 'skills', 'demo');
    await mkdir(skills, { recursive: true });
    await writeFile(join(skills, 'SKILL.md'), 'needle\n');

    const result = await new LocalGrepTool(skills, searchRoots()).execute(SESSION_CTX, {
      pattern: 'needle',
      literal: true,
    } as never);

    expect(result.text).toContain('SKILL.md');
  });

  it('prunes a custom dataDir nested deep under the search root', async () => {
    const custom = join(root, 'profiles', 'dev');
    await mkdir(custom, { recursive: true });
    await writeFile(join(custom, 'config.yaml'), 'needle: synthetic-secret\n');

    const result = await new LocalGrepTool(root, {
      privateRuntimeRoots: [custom, dataDir],
    }).execute(SESSION_CTX, { pattern: 'needle', literal: true, output_mode: 'content' } as never);

    expect(withForwardSlashes(result.text)).toContain('src/app.ts');
    expect(withForwardSlashes(result.text)).not.toContain('profiles/dev');
    expect(result.text).not.toContain('synthetic-secret');
  });

  it('prunes a dataDir whose name looks like a glob', async () => {
    const custom = join(root, 'My [Data]');
    await mkdir(custom, { recursive: true });
    await writeFile(join(custom, 'config.yaml'), 'needle: synthetic-secret\n');
    await writeFile(join(root, 'src', 'My Data.ts'), 'needle\n');

    const result = await new LocalGrepTool(root, {
      privateRuntimeRoots: [custom, dataDir],
    }).execute(SESSION_CTX, { pattern: 'needle', literal: true, output_mode: 'content' } as never);

    expect(withForwardSlashes(result.text)).toContain('src/app.ts');
    expect(result.text).toContain('My Data.ts');
    expect(result.text).not.toContain('synthetic-secret');
    expect(result.text).not.toContain('My [Data]');
  });

  it('does not traverse a workspace symlink pointing into private runtime state', async () => {
    await symlink(dataDir, join(root, 'src', 'runtime-link'));

    const grepResult = await new LocalGrepTool(root, searchRoots()).execute(SESSION_CTX, {
      pattern: 'needle',
      literal: true,
      output_mode: 'content',
    } as never);
    expect(withForwardSlashes(grepResult.text)).toContain('src/app.ts');
    expect(grepResult.text).not.toContain('synthetic-secret');
    expect(grepResult.text).not.toContain('synthetic-token');

    const globResult = await new LocalGlobTool(root, searchRoots()).execute(SESSION_CTX, {
      pattern: '**/*',
    } as never);
    expect(withForwardSlashes(globResult.text)).toContain('src/app.ts');
    expect(globResult.text).not.toContain('config.yaml');
    expect(globResult.text).not.toContain('token.json');
  });

  it('keeps a nested custom dataDir pruned even when glob include_ignored is true', async () => {
    const narrowDir = join(root, 'src', 'sub');
    const nestedPrivate = join(narrowDir, 'runtime-profile');
    await mkdir(nestedPrivate, { recursive: true });
    await writeFile(join(narrowDir, 'keep.ts'), 'export const keep = 1;\n');
    await writeFile(join(nestedPrivate, 'config.yaml'), 'secret: 1\n');

    const result = await new LocalGlobTool(root, {
      privateRuntimeRoots: [nestedPrivate, dataDir],
    }).execute(SESSION_CTX, {
      path: narrowDir,
      pattern: '**/*',
      include_ignored: true,
    } as never);

    expect(result.text).toContain('keep.ts');
    expect(result.text).not.toContain('config.yaml');
    expect(result.text).not.toContain('runtime-profile');
  });

  it('prunes private data when searchRoot and dataDir use different aliases while native realpath fails', async () => {
    const searchAlias = join(root, '..', `search-alias-${Date.now()}`);
    const dataAlias = join(root, '..', `data-alias-${Date.now()}`);
    await symlink(root, searchAlias);
    await symlink(dataDir, dataAlias);
    const failingNative = async () => {
      throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
    };
    const fallbackHost = {
      ...localCoreToolHost,
      fs: {
        ...localCoreToolHost.fs,
        realpath: (p: string) => resolveSearchRealpath(p, failingNative, true),
      },
    };

    try {
      const grepResult = await new CoreGrepTool(searchAlias, fallbackHost, {
        privateRuntimeRoots: [dataAlias],
      }).execute(SESSION_CTX, { pattern: 'needle', literal: true, output_mode: 'content' } as never);
      expect(withForwardSlashes(grepResult.text)).toContain('src/app.ts');
      expect(grepResult.text).not.toContain('synthetic-secret');
      expect(grepResult.text).not.toContain('synthetic-token');

      const globResult = await new CoreGlobTool(searchAlias, fallbackHost, {
        privateRuntimeRoots: [dataAlias],
      }).execute(SESSION_CTX, { pattern: '**/*' } as never);
      expect(withForwardSlashes(globResult.text)).toContain('src/app.ts');
      expect(globResult.text).not.toContain('config.yaml');
    } finally {
      await rm(searchAlias, { force: true, recursive: true });
      await rm(dataAlias, { force: true, recursive: true });
    }
  });

  it('keeps an unrelated project searchable when its sibling private directory cannot be resolved', async () => {
    const project = join(root, 'src');
    await symlink(dataDir, join(project, 'runtime-link'), 'dir');
    const host = {
      ...localCoreToolHost,
      runRg: vi.fn(localCoreToolHost.runRg),
      fs: {
        ...localCoreToolHost.fs,
        realpath: (p: string) => {
          if (p === dataDir) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
          return fsRealpath(p);
        },
      },
    };
    const grep = new CoreGrepTool(project, host, searchRoots());
    const glob = new CoreGlobTool(project, host, searchRoots());
    const text = await grep.execute(SESSION_CTX, { pattern: 'needle', output_mode: 'content' });
    expect(text.text).toContain('app.ts');
    expect(text.text).not.toContain('synthetic-secret');
    const files = await glob.execute(SESSION_CTX, { pattern: '**/*' });
    expect(files.text).toContain('app.ts');
    expect(files.text).not.toContain('config.yaml');

    host.runRg.mockClear();
    for (const path of [root, dataDir, join(dataDir, 'auth')]) {
      await expect(grep.execute(SESSION_CTX, { path, pattern: 'needle' })).rejects.toThrow(
        /Cannot verify private runtime boundary/,
      );
      await expect(glob.execute(SESSION_CTX, { path, pattern: '**/*' })).rejects.toThrow(
        /Cannot verify private runtime boundary/,
      );
    }
    expect(host.runRg).not.toHaveBeenCalled();
  });

  it('stops the scan when the unresolved private root is itself a directory link', async () => {
    const alias = join(root, 'profile-link');
    await symlink(dataDir, alias, 'dir');
    const resolver = (p: string) => {
      if (p === alias) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
      return fsRealpath(p);
    };
    await expect(privateRuntimeExcludeArgs(join(root, 'src'), [alias], resolver)).rejects.toThrow(
      /Cannot verify private runtime boundary/,
    );
  });

  it('preserves a sibling case-distinct business directory on case-sensitive volumes', async () => {
    const upperPrivate = join(root, 'Data');
    await mkdir(upperPrivate, { recursive: true });
    await writeFile(join(upperPrivate, 'config.yaml'), 'needle: private-upper\n');

    const hostFlag = await hostGlobFlagFor(root, 'Data');
    if (hostFlag === '--glob') {
      // Case-sensitive mount (e.g. Linux CI): coexist `Data` and `data` on disk.
      const lowerBusiness = join(root, 'data');
      await mkdir(lowerBusiness, { recursive: true });
      await writeFile(join(lowerBusiness, 'feature.ts'), 'export const needle = "public";\n');

      const grepResult = await new LocalGrepTool(root, {
        privateRuntimeRoots: [upperPrivate, dataDir],
      }).execute(SESSION_CTX, { pattern: 'needle', literal: true, output_mode: 'content' } as never);
      expect(withForwardSlashes(grepResult.text)).toContain('data/feature.ts');
      expect(grepResult.text).not.toContain('private-upper');

      const globResult = await new LocalGlobTool(root, {
        privateRuntimeRoots: [upperPrivate, dataDir],
      }).execute(SESSION_CTX, { pattern: '**/*' } as never);
      expect(withForwardSlashes(globResult.text)).toContain('data/feature.ts');
      expect(withForwardSlashes(globResult.text)).not.toContain('Data/config.yaml');
      return;
    }

    // On a case-insensitive host (default macOS APFS), simulate case-sensitive
    // realpath semantics while still running the real ripgrep binary to verify
    // `--glob=!/Data` excludes `Data/` without matching differently-cased paths.
    await mkdir(join(root, 'pkg', 'data'), { recursive: true });
    await writeFile(join(root, 'pkg', 'data', 'feature.ts'), 'export const needle = "public";\n');
    const rootReal = await fsRealpath(root);
    const caseSensitiveHost = {
      ...localCoreToolHost,
      fs: {
        ...localCoreToolHost.fs,
        realpath: async (p: string) => {
          if (p.endsWith('/dATA') || p.endsWith('\\dATA')) {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          }
          return p.startsWith(root) ? join(rootReal, p.slice(root.length)) : fsRealpath(p);
        },
      },
    };

    const grepResult = await new CoreGrepTool(root, caseSensitiveHost, {
      privateRuntimeRoots: [upperPrivate, dataDir],
    }).execute(SESSION_CTX, { pattern: 'needle', literal: true, output_mode: 'content' } as never);
    expect(withForwardSlashes(grepResult.text)).toContain('pkg/data/feature.ts');
    expect(grepResult.text).not.toContain('private-upper');
  });
});
