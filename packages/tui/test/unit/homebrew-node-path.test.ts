import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  healRecordedNodeToolchainPath,
  stableHomebrewNodeToolchainPath,
} from '../../src/update/homebrew-node-path.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createBrew(prefixParts: readonly string[], formula: string, version: string) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mcode-brew-path-')));
  roots.push(root);
  const prefix = path.join(root, ...prefixParts);
  const keg = path.join(prefix, 'Cellar', formula, version);
  const npmCli = path.join(keg, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  mkdirSync(path.join(keg, 'bin'), { recursive: true });
  mkdirSync(path.dirname(npmCli), { recursive: true });
  writeFileSync(path.join(keg, 'bin', 'node'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(npmCli, '#!/usr/bin/env node\n', { mode: 0o755 });
  symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', path.join(keg, 'bin', 'npm'));
  mkdirSync(path.join(prefix, 'opt'), { recursive: true });
  symlinkSync(path.join('..', 'Cellar', formula, version), path.join(prefix, 'opt', formula));
  return { root, prefix, keg, opt: path.join(prefix, 'opt', formula) };
}

describe('stable Homebrew Node toolchain paths', () => {
  it('maps a live Linuxbrew keg-only node and npm to the formula opt path', () => {
    const brew = createBrew(['home', 'linuxbrew', '.linuxbrew'], 'node@24', '24.21.0_2');
    expect(stableHomebrewNodeToolchainPath(path.join(brew.keg, 'bin', 'node'))).toBe(
      path.join(brew.opt, 'bin', 'node'),
    );
    // npm keeps its command name instead of becoming npm-cli.js.
    expect(stableHomebrewNodeToolchainPath(path.join(brew.keg, 'bin', 'npm'))).toBe(
      path.join(brew.opt, 'bin', 'npm'),
    );
    expect(stableHomebrewNodeToolchainPath(path.join(brew.opt, 'bin', 'node'))).toBe(
      path.join(brew.opt, 'bin', 'node'),
    );
  });

  it('maps a linked bin/node under any Homebrew prefix to the formula opt path', () => {
    const brew = createBrew(['custom-brew'], 'node', '26.7.0');
    mkdirSync(path.join(brew.prefix, 'bin'));
    symlinkSync('../Cellar/node/26.7.0/bin/node', path.join(brew.prefix, 'bin', 'node'));
    symlinkSync('../Cellar/node/26.7.0/bin/npm', path.join(brew.prefix, 'bin', 'npm'));
    expect(stableHomebrewNodeToolchainPath(path.join(brew.prefix, 'bin', 'node'))).toBe(
      path.join(brew.opt, 'bin', 'node'),
    );
    // Linked npm resolves to npm-cli.js; keep the stable command instead of rewriting it.
    expect(stableHomebrewNodeToolchainPath(path.join(brew.prefix, 'bin', 'npm'))).toBe(
      path.join(brew.prefix, 'bin', 'npm'),
    );
  });

  it('heals a keg removed by brew upgrade to the same formula opt path only', () => {
    const brew = createBrew(['home', 'linuxbrew', '.linuxbrew'], 'node@24', '24.21.0_3');
    const removedKeg = path.join(brew.prefix, 'Cellar', 'node@24', '24.21.0_2');
    expect(stableHomebrewNodeToolchainPath(path.join(removedKeg, 'bin', 'node'))).toBe(
      path.join(brew.opt, 'bin', 'node'),
    );
    expect(stableHomebrewNodeToolchainPath(path.join(removedKeg, 'bin', 'npm'))).toBe(
      path.join(brew.opt, 'bin', 'npm'),
    );
    const otherFormula = path.join(brew.prefix, 'Cellar', 'node@22', '22.19.0', 'bin', 'node');
    expect(stableHomebrewNodeToolchainPath(otherFormula)).toBe(otherFormula);
  });

  it('leaves version-manager and managed runtimes unchanged', () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mcode-brew-path-')));
    roots.push(root);
    const nvmNode = path.join(root, '.nvm', 'versions', 'node', 'v24.21.0', 'bin', 'node');
    mkdirSync(path.dirname(nvmNode), { recursive: true });
    writeFileSync(nvmNode, '#!/bin/sh\n', { mode: 0o755 });
    expect(stableHomebrewNodeToolchainPath(nvmNode)).toBe(nvmNode);
    expect(stableHomebrewNodeToolchainPath('C:\\Program Files\\nodejs\\node.exe')).toBe(
      'C:\\Program Files\\nodejs\\node.exe',
    );
  });

  it('heals pruned version directories numerically within the same major and across repeated npm-cli.js upgrades (#733)', () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mcode-mise-dir-scan-')));
    roots.push(root);
    const miseRoot = path.join(root, '.local', 'share', 'mise');
    const prunedNode = path.join(miseRoot, 'installs', 'node', '22.19.0', 'bin', 'node');
    const prunedNpm = path.join(miseRoot, 'installs', 'node', '22.19.0', 'bin', 'npm');
    const unsupportedOld1 = path.join(miseRoot, 'installs', 'node', '22.10.0', 'bin', 'node');
    const unsupportedOld2 = path.join(miseRoot, 'installs', 'node', '22.18.0', 'bin', 'node');
    const newerSiblingNode = path.join(miseRoot, 'installs', 'node', '22.20.0', 'bin', 'node');
    const newerSiblingNpmCli = path.join(
      miseRoot,
      'installs',
      'node',
      '22.20.0',
      'lib',
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    );
    const otherMajorNode = path.join(miseRoot, 'installs', 'node', '24.19.0', 'bin', 'node');
    for (const exe of [unsupportedOld1, unsupportedOld2, newerSiblingNode, otherMajorNode]) {
      mkdirSync(path.dirname(exe), { recursive: true });
      writeFileSync(exe, '#!/bin/sh\n', { mode: 0o755 });
    }
    mkdirSync(path.dirname(newerSiblingNpmCli), { recursive: true });
    writeFileSync(newerSiblingNpmCli, '#!/usr/bin/env node\n', { mode: 0o755 });

    // Upgrade #1: 22.19.0 pruned -> heals to 22.20.0 (and bundled npm-cli.js when bin/npm is absent)
    expect(healRecordedNodeToolchainPath(prunedNode)).toBe(newerSiblingNode);
    expect(healRecordedNodeToolchainPath(prunedNpm)).toBe(newerSiblingNpmCli);

    // Upgrade #2: 22.20.0 pruned after persisting npm-cli.js -> heals again to 22.21.0
    rmSync(path.join(miseRoot, 'installs', 'node', '22.20.0'), { recursive: true, force: true });
    const thirdNode = path.join(miseRoot, 'installs', 'node', '22.21.0', 'bin', 'node');
    const thirdNpm = path.join(miseRoot, 'installs', 'node', '22.21.0', 'bin', 'npm');
    const thirdNpmCli = path.join(
      miseRoot,
      'installs',
      'node',
      '22.21.0',
      'lib',
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    );
    mkdirSync(path.dirname(thirdNode), { recursive: true });
    mkdirSync(path.dirname(thirdNpmCli), { recursive: true });
    writeFileSync(thirdNode, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(thirdNpmCli, '#!/usr/bin/env node\n', { mode: 0o755 });
    symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', thirdNpm);

    // Prerelease directory names such as 22.99.0-rc.1 are ignored so CLI never picks a rejected Node
    const rcNode = path.join(miseRoot, 'installs', 'node', '22.99.0-rc.1', 'bin', 'node');
    mkdirSync(path.dirname(rcNode), { recursive: true });
    writeFileSync(rcNode, '#!/bin/sh\n', { mode: 0o755 });

    expect(healRecordedNodeToolchainPath(newerSiblingNode)).toBe(thirdNode);
    expect(healRecordedNodeToolchainPath(newerSiblingNpmCli, thirdNode)).toBe(thirdNpm);
  });

  it('rejects a shared directory whose bare node binary differs from the probed execPath', () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mcode-shared-dir-node-')));
    roots.push(root);
    const miseRoot = path.join(root, '.local', 'share', 'mise');
    const hostMajor = process.versions.node.split('.')[0]!;
    const prunedNode = path.join(
      miseRoot,
      'installs',
      'node',
      `${hostMajor}.90.0`,
      'bin',
      'node',
    );
    const sharedBin = path.join(root, 'opt-shared', 'bin');
    mkdirSync(sharedBin, { recursive: true });
    // `/opt-shared/bin/node` is an incompatible Node 20, while `shims/node` invokes `/opt-shared/bin/node-supported`:
    // prepending `/opt-shared/bin` to PATH during `npm install` would run Node 20 in postinstall scripts, so reject it!
    writeFileSync(path.join(sharedBin, 'node'), '#!/bin/sh\necho "20.11.0"\n', { mode: 0o755 });
    const supportedBinary = path.join(sharedBin, 'node-supported');
    const preload = path.join(root, 'set-execpath.cjs');
    writeFileSync(
      preload,
      `Object.defineProperty(process, 'execPath', { value: ${JSON.stringify(supportedBinary)} });\n`,
    );
    writeFileSync(
      supportedBinary,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --require ${JSON.stringify(preload)} "$@"\n`,
      { mode: 0o755 },
    );
    const shimNode = path.join(miseRoot, 'shims', 'node');
    mkdirSync(path.dirname(shimNode), { recursive: true });
    writeFileSync(shimNode, `#!/bin/sh\nexec ${JSON.stringify(supportedBinary)} "$@"\n`, {
      mode: 0o755,
    });

    expect(healRecordedNodeToolchainPath(prunedNode)).toBe(prunedNode);
  });

  it('probes manager shims to the exact versioned binary while ignoring helper PATH npm/node decoys and cross-major shims (#733)', () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mcode-mise-shim-only-')));
    roots.push(root);
    const miseRoot = path.join(root, '.local', 'share', 'mise');
    const hostMajor = process.versions.node.split('.')[0]!;
    const crossMajor = hostMajor === '22' ? '24' : '22';
    const crossMajorPrunedNode = path.join(
      miseRoot,
      'installs',
      'node',
      `${crossMajor}.19.0`,
      'bin',
      'node',
    );
    const sameMajorPrunedNode = path.join(
      miseRoot,
      'installs',
      'node',
      `${hostMajor}.90.0`,
      'bin',
      'node',
    );

    // Helper PATH dir containing BOTH an older Node 20 and a decoy npm-cli.js that must NEVER be bound
    const wrongHelperRoot = path.join(root, 'helper-tools');
    const wrongHelperBin = path.join(wrongHelperRoot, 'bin');
    const wrongHelperNpmCli = path.join(
      wrongHelperRoot,
      'lib',
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    );
    mkdirSync(wrongHelperBin, { recursive: true });
    mkdirSync(path.dirname(wrongHelperNpmCli), { recursive: true });
    writeFileSync(path.join(wrongHelperBin, 'node'), '#!/bin/sh\necho "20.11.0"\n', {
      mode: 0o755,
    });
    writeFileSync(wrongHelperNpmCli, '#!/usr/bin/env node\n', { mode: 0o755 });
    symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', path.join(wrongHelperBin, 'npm'));

    const realToolchain = path.join(
      root,
      'external-asdf-data',
      'installs',
      'nodejs',
      `${hostMajor}.91.0`,
    );
    const realToolchainNode = path.join(realToolchain, 'bin', 'node');
    const realToolchainNpm = path.join(realToolchain, 'bin', 'npm');
    const realToolchainNpmCli = path.join(
      realToolchain,
      'lib',
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    );
    mkdirSync(path.dirname(realToolchainNode), { recursive: true });
    mkdirSync(path.dirname(realToolchainNpmCli), { recursive: true });
    const preload = path.join(root, 'set-real-execpath.cjs');
    writeFileSync(
      preload,
      `Object.defineProperty(process, 'execPath', { value: ${JSON.stringify(realToolchainNode)} });\n`,
    );
    writeFileSync(
      realToolchainNode,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --require ${JSON.stringify(preload)} "$@"\n`,
      { mode: 0o755 },
    );
    writeFileSync(realToolchainNpmCli, '#!/usr/bin/env node\n', { mode: 0o755 });
    symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', realToolchainNpm);

    const shimNode = path.join(miseRoot, 'shims', 'node');
    const shimNpm = path.join(miseRoot, 'shims', 'npm');
    mkdirSync(path.dirname(shimNode), { recursive: true });
    // Shim prepends wrongHelperBin (with decoy Node 20 + npm) before exec-ing realToolchainNode
    writeFileSync(
      shimNode,
      `#!/bin/sh\nexport PATH=${JSON.stringify(wrongHelperBin)}:"$PATH"\nexec ${JSON.stringify(realToolchainNode)} "$@"\n`,
      { mode: 0o755 },
    );
    writeFileSync(shimNpm, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    // Cross-major shim is rejected so existing native addons are never run on another ABI
    expect(healRecordedNodeToolchainPath(crossMajorPrunedNode)).toBe(crossMajorPrunedNode);

    // Same-major shim heals directly to the concrete versioned binary & its own npm (never dynamic shims/node or wrongHelperBin!)
    expect(healRecordedNodeToolchainPath(sameMajorPrunedNode)).toBe(realToolchainNode);
    expect(healRecordedNodeToolchainPath(shimNpm, sameMajorPrunedNode)).toBe(realToolchainNpm);

    // Without a bindable npm-cli.js on the probed runtime, npm healing fails closed (never falling back to wrongHelperBin's npm!)
    rmSync(realToolchainNpmCli);
    expect(healRecordedNodeToolchainPath(shimNpm, sameMajorPrunedNode)).toBe(shimNpm);
  });
});
