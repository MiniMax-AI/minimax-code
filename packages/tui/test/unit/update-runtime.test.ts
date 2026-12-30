import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { McodeUpdateApplication } from '../../src/update/application.js';
import {
  createMcodeNpmRuntimeEnvironment,
  resolveMcodeNpmPrefixInstall,
} from '../../src/update/install-source.js';
import { stableProcessNodeExecutable } from '../../src/update/homebrew-node-path.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('npm-prefix runtime consistency', () => {
  it('normalizes Windows PATH aliases without mutating the parent environment', () => {
    const environment = { Path: 'C:\\system;C:\\tools', PATH: 'C:\\other', TOKEN: 'keep' };
    const updated = createMcodeNpmRuntimeEnvironment(
      environment,
      'C:\\mcode runtime\\node.exe',
      'win32',
    );
    expect(updated).toEqual({ PATH: 'C:\\mcode runtime;C:\\other', TOKEN: 'keep' });
    expect(environment.Path).toBe('C:\\system;C:\\tools');
    expect(environment.PATH).toBe('C:\\other');
    expect(
      createMcodeNpmRuntimeEnvironment({ Path: 'C:\\system' }, 'C:\\runtime\\node.exe', 'win32'),
    ).toEqual({ PATH: 'C:\\runtime;C:\\system' });
  });

  it('preserves non-PATH variables and supports an absent Unix PATH', () => {
    expect(
      createMcodeNpmRuntimeEnvironment(
        { Path: 'case-sensitive' },
        '/private/node/bin/node',
        'darwin',
      ),
    ).toEqual({ Path: 'case-sensitive', PATH: '/private/node/bin' });
  });

  it.each([
    [false, 'npm'],
    [true, 'npm'],
  ] as const)(
    'runs npm with the launcher Node and gates activation on SQLite (broken=%s, shim=%s)',
    async (broken, shim) => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-runtime-'));
      roots.push(root);
      const prefix = path.join(root, 'install');
      const npm = path.join(root, shim);
      const npmCli = path.join(root, 'node_modules/npm/bin/npm-cli.js');
      mkdirSync(path.dirname(npmCli), { recursive: true });
      // Neither a Unix shim nor npm.cmd may choose its own runtime.
      writeFileSync(npm, '#!/bin/sh\nexit 42\n', { mode: 0o755 });
      const shadowBin = path.join(root, 'shadow');
      mkdirSync(shadowBin);
      mkdirSync(prefix);
      writeFileSync(path.join(prefix, 'current'), '1.2.3\n');
      // If npm resolves Node from the inherited PATH, it fails before installing.
      writeFileSync(path.join(shadowBin, 'node'), '#!/bin/sh\nexit 42\n', { mode: 0o755 });
      const sqlite = broken
        ? 'module.exports = class { constructor() { throw new Error("NODE_MODULE_VERSION mismatch"); } };'
        : `module.exports = class {
            constructor(file) { if (file !== ':memory:') throw new Error('Unexpected database'); }
            prepare(sql) { if (sql !== 'SELECT 1 AS value') throw new Error('Unexpected query'); return { get: () => ({ value: 1 }) }; }
            close() {}
          };`;
      writeFileSync(
        npmCli,
        `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.execPath !== ${JSON.stringify(process.execPath)}) throw new Error('Wrong npm Node');
const lifecycle = require('node:child_process').spawnSync('node', ['-p', 'process.execPath'], {encoding:'utf8'});
if (lifecycle.status !== 0 || lifecycle.stdout.trim() !== process.execPath) throw new Error('Wrong lifecycle Node');
if (process.argv.includes('view')) { console.log(JSON.stringify('1.2.4')); process.exit(0); }
const prefix = process.argv[process.argv.indexOf('--prefix') + 1];
const root = path.join(prefix, process.platform === 'win32' ? 'node_modules/@minimax-ai/code' : 'lib/node_modules/@minimax-ai/code');
fs.mkdirSync(path.join(root, 'node_modules/better-sqlite3'), { recursive: true });
fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({name:'@minimax-ai/code',version:'1.2.4',bin:{mcode:'cli.js','mcode-tools':'tools.js'}}));
fs.writeFileSync(path.join(root, 'cli.js'), 'console.log("1.2.4");');
fs.writeFileSync(path.join(root, 'tools.js'), 'console.log("mcode-tools 1.2.4");');
fs.writeFileSync(path.join(root, 'node_modules/better-sqlite3/index.js'), ${JSON.stringify(sqlite)});
`,
        { mode: 0o755 },
      );
      chmodSync(npm, 0o755);
      const environment = {
        ...process.env,
        PATH: `${shadowBin}${path.delimiter}${process.env.PATH ?? ''}`,
      };
      const application = new McodeUpdateApplication(
        {
          currentVersion: '1.2.3',
          entryFile: path.join(prefix, 'missing-old-entry.js'),
          runtimeExecutable: process.execPath,
          environment,
          prefixInstall: {
            executable: npm,
            prefix,
            packageName: '@minimax-ai/code',
            registry: 'https://registry.npmjs.org/',
          },
        },
        {
          detectInstallSource: async () => 'npm-prefix',
        },
      );
      const plan = await application.inspect();
      if (broken) {
        await expect(application.apply(plan)).rejects.toThrow('Staged SQLite validation failed');
        expect(readFileSync(path.join(prefix, 'current'), 'utf8')).toBe('1.2.3\n');
      } else {
        await expect(application.apply(plan)).resolves.toMatchObject({ applied: true });
        expect(readFileSync(path.join(prefix, 'current'), 'utf8')).toBe('1.2.4\n');
        expect(
          JSON.parse(readFileSync(path.join(prefix, 'install.json'), 'utf8')).nodeExecutable,
        ).toBe(stableProcessNodeExecutable());
      }
      expect(environment.PATH.startsWith(shadowBin)).toBe(true);
    },
  );

  it('pins npm-prefix updates to the receipt Node across Homebrew-style upgrades', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-runtime-'));
    roots.push(root);
    const prefix = path.join(root, 'install');
    const npm = path.join(root, 'npm');
    const npmCli = path.join(root, 'node_modules/npm/bin/npm-cli.js');
    const brewBin = path.join(root, 'homebrew', 'bin');
    const pinnedNode = path.join(brewBin, 'node');
    mkdirSync(path.dirname(npmCli), { recursive: true });
    mkdirSync(brewBin, { recursive: true });
    writeFileSync(npm, '#!/bin/sh\nexit 42\n', { mode: 0o755 });
    writeFileSync(pinnedNode, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, {
      mode: 0o755,
    });
    const packageRoot = path.join(
      prefix,
      'releases',
      '1.2.3',
      'lib',
      'node_modules',
      '@minimax-ai',
      'code',
    );
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(
      path.join(packageRoot, 'package.json'),
      JSON.stringify({
        name: '@minimax-ai/code',
        version: '1.2.3',
        bin: { mcode: 'cli.js', 'mcode-tools': 'tools.js' },
      }),
    );
    writeFileSync(path.join(packageRoot, 'cli.js'), 'console.log("1.2.3");');
    writeFileSync(path.join(prefix, 'current'), '1.2.3\n');
    writeFileSync(
      path.join(prefix, 'install.json'),
      JSON.stringify({
        schemaVersion: 2,
        product: 'minimax-code',
        updateOwner: 'npm-prefix',
        packageManager: 'npm',
        packageName: '@minimax-ai/code',
        registry: 'https://registry.npmjs.org/',
        distTag: 'latest',
        npmExecutable: npm,
        nodeExecutable: pinnedNode,
        prefix,
        layoutVersion: 2,
        releasesDirectory: 'releases',
        currentFile: 'current',
      }),
    );
    writeFileSync(
      npmCli,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('view')) { console.log(JSON.stringify('1.2.4')); process.exit(0); }
const prefix = process.argv[process.argv.indexOf('--prefix') + 1];
const root = path.join(prefix, 'lib/node_modules/@minimax-ai/code');
fs.mkdirSync(path.join(root, 'node_modules/better-sqlite3'), { recursive: true });
fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({name:'@minimax-ai/code',version:'1.2.4',bin:{mcode:'cli.js','mcode-tools':'tools.js'}}));
fs.writeFileSync(path.join(root, 'cli.js'), 'console.log("1.2.4");');
fs.writeFileSync(path.join(root, 'tools.js'), 'console.log("mcode-tools 1.2.4");');
fs.writeFileSync(path.join(root, 'node_modules/better-sqlite3/index.js'), 'module.exports = class { constructor() {} prepare() { return { get: () => ({ value: 1 }) }; } close() {} };');
`,
      { mode: 0o755 },
    );

    const application = new McodeUpdateApplication(
      {
        currentVersion: '1.2.3',
        entryFile: path.join(packageRoot, 'cli.js'),
        environment: { ...process.env },
      },
      {
        detectInstallSource: async () => 'npm-prefix',
      },
    );
    await expect(application.apply(await application.inspect())).resolves.toMatchObject({
      applied: true,
    });
    expect(readFileSync(path.join(prefix, 'current'), 'utf8')).toBe('1.2.4\n');
    expect(JSON.parse(readFileSync(path.join(prefix, 'install.json'), 'utf8')).nodeExecutable).toBe(
      pinnedNode,
    );
    const releaseLauncher = path.join(prefix, 'releases', '1.2.4', '.mcode-launcher');
    const launcherContents = readFileSync(releaseLauncher, 'utf8');
    expect(launcherContents).toContain(`node='${pinnedNode}'`);
    expect(launcherContents).not.toContain(process.execPath);
    expect(spawnSync(releaseLauncher, ['--version']).stdout.toString()).toBe('1.2.4\n');

    rmSync(pinnedNode);
    const missing = spawnSync(releaseLauncher, ['--version']);
    expect(missing.status).toBe(127);
    expect(missing.stderr.toString()).toMatch(/Node runtime is missing/u);
    expect(missing.stderr.toString()).toMatch(/re-run the MCode installer/u);
  });

  it('heals receipts pinned to a Homebrew Cellar keg via the stable opt path', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-runtime-'));
    roots.push(root);
    const brewRoot = path.join(root, 'homebrew');
    const kegNode = path.join(brewRoot, 'Cellar', 'node', '26.7.0', 'bin', 'node');
    placeNodeBinaryAt(kegNode);
    const optLink = path.join(brewRoot, 'opt', 'node');
    mkdirSync(path.dirname(optLink), { recursive: true });
    symlinkSync(path.join(brewRoot, 'Cellar', 'node', '26.7.0'), optLink);
    const optNode = path.join(optLink, 'bin', 'node');

    const result = await runNpmPrefixUpdate(root, kegNode);
    expect(result.outcome).toMatchObject({ applied: true });
    expect(result.receiptNode).toBe(optNode);
    expect(result.launcher).toContain(`node='${optNode}'`);
    expect(result.launcher).not.toContain('/Cellar/');
    const releaseLauncher = path.join(result.prefix, 'releases', '1.2.4', '.mcode-launcher');
    expect(spawnSync(releaseLauncher, ['--version']).stdout.toString()).toBe('1.2.4\n');
  });

  it('heals receipts whose Homebrew keg node and npm were removed by brew upgrade', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-runtime-'));
    roots.push(root);
    const brewRoot = path.join(realpathSync(root), 'home', 'linuxbrew', '.linuxbrew');
    const upgradedKeg = path.join(brewRoot, 'Cellar', 'node@24', '24.21.0_3');
    placeNodeBinaryAt(path.join(upgradedKeg, 'bin', 'node'));
    const npmCli = path.join(upgradedKeg, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    mkdirSync(path.dirname(npmCli), { recursive: true });
    writeFileSync(npmCli, FAKE_NPM_CLI, { mode: 0o755 });
    symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', path.join(upgradedKeg, 'bin', 'npm'));
    const optLink = path.join(brewRoot, 'opt', 'node@24');
    mkdirSync(path.dirname(optLink), { recursive: true });
    symlinkSync(path.join('..', 'Cellar', 'node@24', '24.21.0_3'), optLink);
    // Older installers recorded the keg that brew upgrade has since deleted.
    const removedKeg = path.join(brewRoot, 'Cellar', 'node@24', '24.21.0_2');

    const result = await runNpmPrefixUpdate(root, path.join(removedKeg, 'bin', 'node'), {
      npmExecutable: path.join(removedKeg, 'bin', 'npm'),
    });
    expect(result.outcome).toMatchObject({ applied: true });
    expect(result.receiptNode).toBe(path.join(optLink, 'bin', 'node'));
    expect(result.receiptNpm).toBe(path.join(optLink, 'bin', 'npm'));
    expect(result.launcher).toContain(`node='${path.join(optLink, 'bin', 'node')}'`);
    expect(result.launcher).not.toContain('/Cellar/');
  });

  it('heals receipts and launchers when mise upgrades Node and prunes the old version (#733)', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-runtime-'));
    roots.push(root);
    const writeStandaloneNodeWrapper = (target: string) => {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, {
        mode: 0o755,
      });
    };
    const miseRoot = path.join(realpathSync(root), '.local', 'share', 'mise');
    const upgradedInstall = path.join(miseRoot, 'installs', 'node', '26.15.1');
    writeStandaloneNodeWrapper(path.join(upgradedInstall, 'bin', 'node'));
    const npmCli = path.join(upgradedInstall, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    mkdirSync(path.dirname(npmCli), { recursive: true });
    writeFileSync(npmCli, FAKE_NPM_CLI, { mode: 0o755 });
    symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', path.join(upgradedInstall, 'bin', 'npm'));
    const prunedInstall = path.join(miseRoot, 'installs', 'node', '26.13.1');

    const result = await runNpmPrefixUpdate(root, path.join(prunedInstall, 'bin', 'node'), {
      npmExecutable: path.join(prunedInstall, 'bin', 'npm'),
    });
    expect(result.outcome).toMatchObject({ applied: true });
    expect(result.receiptNode).toBe(path.join(upgradedInstall, 'bin', 'node'));
    expect(result.receiptNpm).toBe(path.join(upgradedInstall, 'bin', 'npm'));
    const releaseLauncher = path.join(result.prefix, 'releases', '1.2.4', '.mcode-launcher');
    expect(spawnSync(releaseLauncher, ['--version']).stdout.toString()).toBe('1.2.4\n');

    // Simulate a subsequent nvm/mise upgrade + prune with unsupported 22.10.0 / 22.18.0 alongside 26.16.0
    const nextInstall = path.join(miseRoot, 'installs', 'node', '26.16.0');
    writeStandaloneNodeWrapper(path.join(nextInstall, 'bin', 'node'));
    rmSync(upgradedInstall, { recursive: true, force: true });
    const afterPrune = spawnSync(releaseLauncher, ['--version'], {
      env: { ...process.env, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
    });
    expect(afterPrune.status).toBe(0);
    expect(afterPrune.stdout).toBe('1.2.4\n');
  });

  it('completes inspect and apply when install.json directly records a live script shims/npm and skips unsupported 22.10/22.18 or cross-major shims (#733)', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-shims-'));
    roots.push(root);
    const realRoot = realpathSync(root);
    const asdfRoot = path.join(realRoot, '.asdf');
    const hostMajor = process.versions.node.split('.')[0]!;
    const crossMajor = hostMajor === '22' ? '24' : '22';

    // Actual active Node toolchain lives behind shims/node (e.g. custom ASDF_DATA_DIR, same major)
    const activeToolchain = path.join(
      realRoot,
      'custom-asdf-data',
      'installs',
      'nodejs',
      `${hostMajor}.91.0`,
    );
    const activeNode = path.join(activeToolchain, 'bin', 'node');
    const activeNpm = path.join(activeToolchain, 'bin', 'npm');
    const activeNpmCli = path.join(
      activeToolchain,
      'lib',
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    );
    mkdirSync(path.dirname(activeNode), { recursive: true });
    mkdirSync(path.dirname(activeNpmCli), { recursive: true });
    const preload = path.join(realRoot, 'set-active-execpath.cjs');
    writeFileSync(
      preload,
      `Object.defineProperty(process, 'execPath', { value: ${JSON.stringify(activeNode)} });\n`,
    );
    writeFileSync(
      activeNode,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --require ${JSON.stringify(preload)} "$@"\n`,
      { mode: 0o755 },
    );
    writeFileSync(activeNpmCli, FAKE_NPM_CLI, { mode: 0o755 });
    symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', activeNpm);

    const shimNode = path.join(asdfRoot, 'shims', 'node');
    const shimNpm = path.join(asdfRoot, 'shims', 'npm');
    mkdirSync(path.dirname(shimNode), { recursive: true });
    // Shim delegates via a custom manager helper command on user's PATH (outside /usr/bin:/bin)
    const customManagerBin = path.join(realRoot, 'custom-manager-cli');
    mkdirSync(customManagerBin, { recursive: true });
    writeFileSync(
      path.join(customManagerBin, 'fake-asdf-exec'),
      `#!/bin/sh\nexec ${JSON.stringify(activeNode)} "$@"\n`,
      { mode: 0o755 },
    );
    writeFileSync(shimNode, '#!/bin/sh\nexec fake-asdf-exec "$@"\n', { mode: 0o755 });
    const prevPath = process.env.PATH;
    process.env.PATH = `${customManagerBin}:${prevPath ?? '/usr/bin:/bin'}`;
    // Live plain script shim directly recorded in install.json with no adjacent npm-cli.js
    writeFileSync(shimNpm, '#!/bin/sh\necho "raw script shim" >&2\nexit 88\n', { mode: 0o755 });

    const prunedInstall = path.join(asdfRoot, 'installs', 'nodejs', `${hostMajor}.90.0`);
    const result = await runNpmPrefixUpdate(root, path.join(prunedInstall, 'bin', 'node'), {
      npmExecutable: shimNpm,
    });
    expect(result.outcome).toMatchObject({ applied: true });
    // Pins the healed release directly to the concrete versioned binary (never dynamic shims/node) so
    // switching shims/node to an unsupported project Node 20 later cannot break MCode startup!
    expect(result.receiptNode).toBe(activeNode);
    expect(result.receiptNpm).toBe(activeNpm);
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    // Also verify CLI startup process registration does not invoke shims/node synchronously
    const probeMarker = path.join(realRoot, 'shim-probed-on-startup');
    writeFileSync(
      shimNode,
      `#!/bin/sh\necho x >> ${JSON.stringify(probeMarker)}\necho "project node 20" >&2\nexit 97\n`,
      { mode: 0o755 },
    );
    // Even when install.json points to a pruned directory + script shim, CLI startup registration never spawns shims/node,
    // and a full resolveMcodeNpmPrefixInstall read probes a failing shim at most ONCE (never 3x).
    const savedReceipt = readFileSync(path.join(result.prefix, 'install.json'), 'utf8');
    writeFileSync(
      path.join(result.prefix, 'install.json'),
      JSON.stringify({
        ...JSON.parse(savedReceipt),
        nodeExecutable: path.join(prunedInstall, 'bin', 'node'),
        npmExecutable: shimNpm,
      }),
    );
    const entry124 = path.join(
      result.prefix,
      'releases',
      '1.2.4',
      'lib',
      'node_modules',
      '@minimax-ai',
      'code',
      'cli.js',
    );
    const { registerMcodePrefixProcess } = await import('../../src/update/prefix-update.js');
    const unregister = registerMcodePrefixProcess(entry124);
    unregister?.();
    expect(existsSync(probeMarker)).toBe(false);
    resolveMcodeNpmPrefixInstall(entry124);
    expect(readFileSync(probeMarker, 'utf8').trim().split('\n')).toHaveLength(1);
    // When npm is unrecoverable in an owned npm-prefix, detectMcodeInstallSource returns 'unsupported' instead of 'npm-global'
    rmSync(shimNpm, { force: true });
    const { detectMcodeInstallSource } = await import('../../src/update/install-source.js');
    await expect(
      detectMcodeInstallSource({
        installRoot: path.join(realRoot, 'not-managed'),
        packageRoot: () => path.dirname(entry124),
        prefixInstall: () => resolveMcodeNpmPrefixInstall(entry124),
      }),
    ).resolves.toBe('unsupported');
    writeFileSync(path.join(result.prefix, 'install.json'), savedReceipt);
    const healedLauncher = path.join(result.prefix, 'releases', '1.2.4', '.mcode-launcher');
    expect(spawnSync(healedLauncher, ['--version'], { encoding: 'utf8' }).stdout).toBe('1.2.4\n');

    // Populate unsupported 22.10.0 and 22.18.0 siblings alongside supported 22.20.0; verify Unix
    // launcher skips unsupported 22.x and picks 22.20.0, and refuses a cross-major shim when no 22.x exists.
    for (const badVer of ['22.10.0', '22.18.0']) {
      const badNode = path.join(asdfRoot, 'installs', 'nodejs', badVer, 'bin', 'node');
      mkdirSync(path.dirname(badNode), { recursive: true });
      writeFileSync(badNode, '#!/bin/sh\necho "unsupported old node" >&2\nexit 99\n', {
        mode: 0o755,
      });
    }
    const v2220Node = path.join(asdfRoot, 'installs', 'nodejs', '22.20.0', 'bin', 'node');
    mkdirSync(path.dirname(v2220Node), { recursive: true });
    writeFileSync(v2220Node, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, {
      mode: 0o755,
    });
    // Rewrite a version-manager release launcher to pin missing 22.19.0
    const vmUpdateRoot = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-vm-launcher-'));
    roots.push(vmUpdateRoot);
    const vmNode = path.join(asdfRoot, 'installs', 'nodejs', `${hostMajor}.92.0`, 'bin', 'node');
    const vmNpm = path.join(asdfRoot, 'installs', 'nodejs', `${hostMajor}.92.0`, 'bin', 'npm');
    const vmNpmCli = path.join(
      asdfRoot,
      'installs',
      'nodejs',
      `${hostMajor}.92.0`,
      'lib',
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    );
    mkdirSync(path.dirname(vmNode), { recursive: true });
    mkdirSync(path.dirname(vmNpmCli), { recursive: true });
    writeFileSync(vmNode, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, {
      mode: 0o755,
    });
    writeFileSync(vmNpmCli, FAKE_NPM_CLI, { mode: 0o755 });
    symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', vmNpm);
    const vmResult = await runNpmPrefixUpdate(vmUpdateRoot, vmNode, { npmExecutable: vmNpm });
    const pinnedLauncher = path.join(vmResult.prefix, 'releases', '1.2.4', '.mcode-launcher');
    const missing2219 = path.join(asdfRoot, 'installs', 'nodejs', '22.19.0', 'bin', 'node');
    writeFileSync(
      pinnedLauncher,
      readFileSync(pinnedLauncher, 'utf8').replace(`node='${vmNode}'`, `node='${missing2219}'`),
      { mode: 0o700 },
    );
    const fallbackRun = spawnSync(pinnedLauncher, ['--version'], {
      env: { ...process.env, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
    });
    expect(fallbackRun.status).toBe(0);
    expect(fallbackRun.stdout).toBe('1.2.4\n');

    // When all supported same-major installs are removed and shims/node belongs to a different major,
    // the launcher fails closed with exit 127 instead of loading native addons under another Node ABI.
    rmSync(path.join(asdfRoot, 'installs', 'nodejs', '22.20.0'), { recursive: true, force: true });
    const missingCrossMajor = path.join(
      asdfRoot,
      'installs',
      'nodejs',
      `${crossMajor}.19.0`,
      'bin',
      'node',
    );
    writeFileSync(
      pinnedLauncher,
      readFileSync(pinnedLauncher, 'utf8').replace(
        `node='${missing2219}'`,
        `node='${missingCrossMajor}'`,
      ),
      { mode: 0o700 },
    );
    const crossMajorRun = spawnSync(pinnedLauncher, ['--version'], {
      env: { ...process.env, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
    });
    expect(crossMajorRun.status).toBe(127);
  });

  it('falls back to the running Node when the receipt Node is unusable', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-runtime-'));
    roots.push(root);

    const result = await runNpmPrefixUpdate(root, path.join(root, 'removed', 'bin', 'node'));
    expect(result.outcome).toMatchObject({ applied: true });
    expect(result.receiptNode).toBe(stableProcessNodeExecutable());
    expect(result.launcher).toContain(`node='${stableProcessNodeExecutable()}'`);
  });

  it('ignores unusable receipt Node executables and legacy receipts', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-runtime-'));
    roots.push(root);
    const npm = path.join(root, 'npm');
    writeFileSync(npm, '#!/bin/sh\nexit 42\n', { mode: 0o755 });
    const prefix = path.join(root, 'install');
    const legacyEntry = path.join(prefix, 'lib', 'node_modules', '@minimax-ai', 'code', 'cli.js');
    const versionedEntry = path.join(
      prefix,
      'releases',
      '1.0.0',
      'lib',
      'node_modules',
      '@minimax-ai',
      'code',
      'cli.js',
    );
    for (const entry of [legacyEntry, versionedEntry]) {
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(
        path.join(path.dirname(entry), 'package.json'),
        JSON.stringify({ name: '@minimax-ai/code', version: '1.0.0' }),
      );
      writeFileSync(entry, 'console.log("1.0.0");');
    }
    const directory = path.join(root, 'directory');
    mkdirSync(directory);
    const writeReceipt = (extra: Record<string, unknown> = {}) =>
      writeFileSync(
        path.join(prefix, 'install.json'),
        JSON.stringify({
          schemaVersion: 2,
          product: 'minimax-code',
          updateOwner: 'npm-prefix',
          packageManager: 'npm',
          packageName: '@minimax-ai/code',
          registry: 'https://registry.npmjs.org/',
          distTag: 'latest',
          npmExecutable: npm,
          prefix,
          layoutVersion: 2,
          releasesDirectory: 'releases',
          currentFile: 'current',
          ...extra,
        }),
      );

    writeReceipt({ nodeExecutable: 'bin/node' });
    expect(resolveMcodeNpmPrefixInstall(versionedEntry)?.nodeExecutable).toBeUndefined();
    writeReceipt({ nodeExecutable: path.join(root, 'missing', 'node') });
    expect(resolveMcodeNpmPrefixInstall(versionedEntry)?.nodeExecutable).toBeUndefined();
    writeReceipt({ nodeExecutable: directory });
    expect(resolveMcodeNpmPrefixInstall(versionedEntry)?.nodeExecutable).toBeUndefined();

    writeFileSync(
      path.join(prefix, 'install.json'),
      JSON.stringify({
        schemaVersion: 1,
        product: 'minimax-code',
        updateOwner: 'npm-prefix',
        packageManager: 'npm',
        packageName: '@minimax-ai/code',
        registry: 'https://registry.npmjs.org/',
        distTag: 'latest',
        npmExecutable: npm,
        prefix,
      }),
    );
    const legacyInstall = resolveMcodeNpmPrefixInstall(legacyEntry);
    expect(legacyInstall).toBeDefined();
    expect(legacyInstall?.nodeExecutable).toBeUndefined();

    const brewRoot = path.join(root, 'homebrew');
    const kegNode = path.join(brewRoot, 'Cellar', 'node', '26.7.0', 'bin', 'node');
    placeNodeBinaryAt(kegNode);
    const optLink = path.join(brewRoot, 'opt', 'node');
    mkdirSync(path.dirname(optLink), { recursive: true });
    symlinkSync(path.join(brewRoot, 'Cellar', 'node', '26.7.0'), optLink);
    writeReceipt({ nodeExecutable: path.join(optLink, 'bin', 'node') });
    expect(resolveMcodeNpmPrefixInstall(versionedEntry)?.nodeExecutable).toBe(
      path.join(optLink, 'bin', 'node'),
    );
  });
});

// Receipt healing compares realpaths only; a symlink keg runs the host Node without copying
// the whole binary (and Homebrew's shared libnode resolves from the real executable).
function placeNodeBinaryAt(target: string) {
  mkdirSync(path.dirname(target), { recursive: true });
  symlinkSync(realpathSync(process.execPath), target);
}

const FAKE_NPM_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('view')) { console.log(JSON.stringify('1.2.4')); process.exit(0); }
const prefix = process.argv[process.argv.indexOf('--prefix') + 1];
const root = path.join(prefix, 'lib/node_modules/@minimax-ai/code');
fs.mkdirSync(path.join(root, 'node_modules/better-sqlite3'), { recursive: true });
fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({name:'@minimax-ai/code',version:'1.2.4',bin:{mcode:'cli.js','mcode-tools':'tools.js'}}));
fs.writeFileSync(path.join(root, 'cli.js'), 'console.log("1.2.4");');
fs.writeFileSync(path.join(root, 'tools.js'), 'console.log("mcode-tools 1.2.4");');
fs.writeFileSync(path.join(root, 'node_modules/better-sqlite3/index.js'), 'module.exports = class { constructor() {} prepare() { return { get: () => ({ value: 1 }) }; } close() {} };');
`;

async function runNpmPrefixUpdate(
  root: string,
  nodeExecutable: string | undefined,
  options: { readonly npmExecutable?: string } = {},
): Promise<{
  prefix: string;
  receiptNode: unknown;
  receiptNpm: unknown;
  launcher: string;
  outcome: unknown;
}> {
  const prefix = path.join(root, 'install');
  const npm = path.join(root, 'npm');
  const npmCli = path.join(root, 'node_modules/npm/bin/npm-cli.js');
  mkdirSync(path.dirname(npmCli), { recursive: true });
  writeFileSync(npm, '#!/bin/sh\nexit 42\n', { mode: 0o755 });
  const packageRoot = path.join(
    prefix,
    'releases',
    '1.2.3',
    'lib',
    'node_modules',
    '@minimax-ai',
    'code',
  );
  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({
      name: '@minimax-ai/code',
      version: '1.2.3',
      bin: { mcode: 'cli.js', 'mcode-tools': 'tools.js' },
    }),
  );
  writeFileSync(path.join(packageRoot, 'cli.js'), 'console.log("1.2.3");');
  writeFileSync(path.join(prefix, 'current'), '1.2.3\n');
  writeFileSync(
    path.join(prefix, 'install.json'),
    JSON.stringify({
      schemaVersion: 2,
      product: 'minimax-code',
      updateOwner: 'npm-prefix',
      packageManager: 'npm',
      packageName: '@minimax-ai/code',
      registry: 'https://registry.npmjs.org/',
      distTag: 'latest',
      npmExecutable: options.npmExecutable ?? npm,
      ...(nodeExecutable ? { nodeExecutable } : {}),
      prefix,
      layoutVersion: 2,
      releasesDirectory: 'releases',
      currentFile: 'current',
    }),
  );
  writeFileSync(npmCli, FAKE_NPM_CLI, { mode: 0o755 });

  const application = new McodeUpdateApplication(
    {
      currentVersion: '1.2.3',
      entryFile: path.join(packageRoot, 'cli.js'),
      environment: { ...process.env },
    },
    {
      detectInstallSource: async () => 'npm-prefix',
    },
  );
  const outcome = await application.apply(await application.inspect());
  const receipt = JSON.parse(readFileSync(path.join(prefix, 'install.json'), 'utf8'));
  const launcher = readFileSync(path.join(prefix, 'releases', '1.2.4', '.mcode-launcher'), 'utf8');
  return {
    prefix,
    receiptNode: receipt.nodeExecutable,
    receiptNpm: receipt.npmExecutable,
    launcher,
    outcome,
  };
}
