import { execFile as execFileCallback, spawn } from 'node:child_process';

import fs from 'node:fs/promises';

import { homedir } from 'node:os';

import path from 'node:path';

import { promisify } from 'node:util';

import {
  IDE_APPS_CACHE_TTL_MS,
  IDE_APP_RESOLVE_CONCURRENCY,
  IDE_CATALOG,
  IDE_PATH_PROBE_CONCURRENCY,
  IDE_UNAVAILABLE_REASON,
  isPresentationApp,
  isPresentationFile,
  type IdeAppInfo,
  type IdeAppsResponse,
  type IdeCatalogEntry,
  type ResolvedIdeAppInfo,
} from './catalog.js';

import { logger } from '../../../infra/logging/logger.js';

import { toNativeWindowsDrivePath } from '../files/path-utils.js';

import {
  pathExists,
  IdeLauncherError,
  resolvePath,
  assertWithinWorkspace,
  assertRegularFileExists,
  expandTilde,
} from './launch-target.js';

const execFile = promisify(execFileCallback);

/**
 * Editors whose CLI reveals a line with `-g <file>:<line>`, mapped to the CLI
 * shipped inside their macOS bundle (relative to the .app root).
 */
const GOTO_LINE_MAC_BUNDLED_CLI: Partial<Record<IdeCatalogEntry['family'], readonly string[]>> = {
  vscode: ['Contents', 'Resources', 'app', 'bin', 'code'],
  cursor: ['Contents', 'Resources', 'app', 'bin', 'cursor'],
};

/**
 * The bundled CLI normally exits as soon as it hands the file to the editor.
 * Cap the wait so a CLI that never exits cannot hold the open-in-ide request.
 */
const GOTO_LINE_CLI_TIMEOUT_MS = 5_000;

export interface IdeOpenOptions {
  /** Open only the file; never fall back to the workspace. */
  fileOnly?: boolean;
  /** 1-based line to reveal; only editors with a goto CLI (VS Code, Cursor) use it. */
  line?: number;
}

function gotoLineArgs(
  entry: IdeCatalogEntry,
  filePath: string,
  line: number | undefined,
): string[] | null {
  return GOTO_LINE_MAC_BUNDLED_CLI[entry.family] && line !== undefined
    ? ['-g', `${filePath}:${line}`]
    : null;
}

function withRequestedLine(target: IdeOpenTarget, line: number | undefined): IdeOpenTarget {
  return target.filePath && line !== undefined ? { ...target, line } : target;
}

interface IdeAppsCacheEntry {
  expiresAt: number;
  apps: ResolvedIdeAppInfo[];
}

interface IdeOpenTarget {
  workspaceRoot?: string;
  filePath?: string;
  /** 1-based line to reveal; only editors with a goto CLI (VS Code, Cursor) use it. */
  line?: number;
}

interface RunCommandOptions {
  windowsHide?: boolean;
  windowsVerbatimArguments?: boolean;
  ignoreExitCode?: boolean;
}

function stripIdeLaunchFields(app: ResolvedIdeAppInfo): IdeAppInfo {
  const result: IdeAppInfo = {
    id: app.id,
    name: app.name,
    family: app.family,
    available: app.available,
  };
  if (app.appPath) result.appPath = app.appPath;
  if (app.iconDataUrl) result.iconDataUrl = app.iconDataUrl;
  if (app.unavailableReason) result.unavailableReason = app.unavailableReason;
  return result;
}

function cloneResolvedIdeApps(apps: ResolvedIdeAppInfo[]): ResolvedIdeAppInfo[] {
  return apps.map((app) => ({ ...app }));
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await worker(items[index] as T, index);
      }
    }),
  );
  return results;
}

async function firstExistingPathConcurrent(candidates: string[]): Promise<string | null> {
  if (candidates.length === 0) return null;
  const results = await mapWithConcurrency(
    candidates,
    IDE_PATH_PROBE_CONCURRENCY,
    async (candidate) => ((await pathExists(candidate)) ? candidate : null),
  );
  return results.find((candidate): candidate is string => Boolean(candidate)) ?? null;
}

function macApplicationRoots(): string[] {
  const roots = [
    '/Applications',
    '/System/Applications',
    '/System/Applications/Utilities',
    '/System/Library/CoreServices',
  ];
  const home = homedir();
  if (home) roots.push(path.join(home, 'Applications'));
  return roots;
}

function findContainingMacApp(targetPath: string): string | null {
  let current = path.resolve(targetPath);
  const root = path.parse(current).root;
  while (current && current !== root) {
    if (path.extname(current) === '.app') return current;
    current = path.dirname(current);
  }
  return null;
}

async function runCommand(
  file: string,
  args: string[],
  options: RunCommandOptions = {},
): Promise<void> {
  const needsShell = process.platform === 'win32' && !/\.(exe|com)$/i.test(file);
  try {
    if (needsShell) {
      const quoted = [`"${file}"`, ...args.map((a) => `"${a}"`)].join(' ');
      await execFile('cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
        windowsHide: options.windowsHide ?? true,
        windowsVerbatimArguments: true,
      });
    } else {
      await execFile(file, args, {
        windowsHide: options.windowsHide ?? true,
        windowsVerbatimArguments: options.windowsVerbatimArguments,
      });
    }
  } catch (error) {
    if (options.ignoreExitCode) return;
    const message = error instanceof Error ? error.message : String(error);
    throw new IdeLauncherError(message || `Failed to start ${file}`, 'IDE_OPEN_FAILED', 422);
  }
}

async function whichBinary(binary: string): Promise<string | null> {
  if (!binary) return null;
  const command = process.platform === 'win32' ? 'where' : 'which';
  try {
    const result = await execFile(command, [binary], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const stdout = String(result.stdout ?? '');
    return (
      stdout
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .find(Boolean) ?? null
    );
  } catch {
    return null;
  }
}

function launchPresentationProcess(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      shell: false,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.once('error', (error) =>
      reject(new IdeLauncherError(error.message, 'IDE_OPEN_FAILED', 422)),
    );
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

export class IdeLauncher {
  private readonly ideAppsCache = new Map<NodeJS.Platform, IdeAppsCacheEntry>();

  private readonly ideAppsRequests = new Map<NodeJS.Platform, Promise<ResolvedIdeAppInfo[]>>();

  async listIdeApps(): Promise<IdeAppsResponse> {
    return this.resolveCachedIdeApps();
  }

  async openWorkspaceInIde(
    workspaceDir: string | undefined,
    ideId: string,
    filePath?: string,
    options: IdeOpenOptions = {},
  ): Promise<void> {
    const entry = IDE_CATALOG.find((item) => item.id === ideId);
    if (!entry) {
      throw new IdeLauncherError(`Unsupported IDE: ${ideId}`, 'IDE_APP_UNSUPPORTED', 400);
    }
    const target = withRequestedLine(
      await this.resolveIdeOpenTarget(workspaceDir, filePath, options.fileOnly),
      options.line,
    );
    if (isPresentationApp(entry) && (!target.filePath || !isPresentationFile(target.filePath))) {
      throw new IdeLauncherError(
        'A presentation file is required for this application',
        'PRESENTATION_FILE_REQUIRED',
        400,
      );
    }

    const cachedApp = this.getCachedIdeApp(ideId);
    if (cachedApp?.available && cachedApp.launchTarget && cachedApp.launchKind) {
      try {
        await this.launchIdeOpenTarget(target, entry, cachedApp);
        return;
      } catch {
        // The cached launch target may be stale; fall through to a fresh resolve.
      }
    }

    const app = await this.resolveIdeApp(entry);
    await this.launchIdeOpenTarget(target, entry, app);
    this.updateCachedIdeApp(process.platform, app);
  }

  private async resolveWorkspaceDirectory(workspaceDir: string): Promise<string> {
    const workspaceRoot = resolvePath(workspaceDir);
    try {
      const info = await fs.stat(workspaceRoot);
      if (!info.isDirectory()) {
        throw new IdeLauncherError('Workspace is not a directory', 'NOT_A_DIRECTORY', 400);
      }
      return workspaceRoot;
    } catch (error) {
      if (error instanceof IdeLauncherError) throw error;
      throw new IdeLauncherError('Workspace not found', 'NOT_FOUND', 404);
    }
  }

  private async resolveIdeOpenTarget(
    workspaceDir?: string,
    filePath?: string,
    fileOnly = false,
  ): Promise<IdeOpenTarget> {
    const workspaceRoot = workspaceDir
      ? await this.resolveWorkspaceDirectory(workspaceDir)
      : undefined;
    const rawPath = filePath?.trim();
    // Models may write file-URI style drive paths (/D:/x); win32 maps them to D:\x.
    const trimmedPath = rawPath ? toNativeWindowsDrivePath(rawPath) : rawPath;

    if (!trimmedPath) {
      if (workspaceRoot && !fileOnly) return { workspaceRoot };
      throw new IdeLauncherError('workspace or path is required', 'VALIDATION_ERROR', 400);
    }

    if (workspaceRoot) return this.resolveWorkspaceFileTarget(workspaceRoot, trimmedPath, fileOnly);

    const expandedPath = expandTilde(trimmedPath);
    if (!path.isAbsolute(expandedPath)) {
      throw new IdeLauncherError(
        'path must be absolute when workspace is not provided',
        'VALIDATION_ERROR',
        400,
      );
    }
    const absoluteFilePath = path.resolve(expandedPath);
    await assertRegularFileExists(absoluteFilePath);
    return { filePath: absoluteFilePath };
  }

  private async resolveWorkspaceFileTarget(
    workspaceRoot: string,
    filePath: string,
    fileOnly: boolean,
  ): Promise<IdeOpenTarget> {
    assertWithinWorkspace(workspaceRoot, filePath);
    const absoluteFilePath = path.isAbsolute(filePath)
      ? path.resolve(filePath)
      : path.resolve(workspaceRoot, filePath);
    try {
      await assertRegularFileExists(absoluteFilePath);
      // File previews must not report success after opening only the workspace.
      return fileOnly
        ? { filePath: absoluteFilePath }
        : { workspaceRoot, filePath: absoluteFilePath };
    } catch (error) {
      if (fileOnly) throw error;
      return { workspaceRoot };
    }
  }

  private async resolveCachedIdeApps(): Promise<IdeAppsResponse> {
    const platform = process.platform;
    const now = Date.now();
    const cached = this.ideAppsCache.get(platform);
    if (cached) {
      const stale = cached.expiresAt <= now;
      if (stale) this.refreshIdeAppsCacheInBackground(platform);
      return {
        apps: cached.apps.map(stripIdeLaunchFields),
        stale,
      };
    }

    return {
      apps: (await this.refreshIdeAppsCache(platform)).map(stripIdeLaunchFields),
      stale: false,
    };
  }

  private refreshIdeAppsCacheInBackground(platform: NodeJS.Platform): void {
    if (this.ideAppsRequests.has(platform)) return;
    this.ideAppsRequests.set(platform, this.scanIdeAppsInBackground(platform));
  }

  private async scanIdeAppsInBackground(platform: NodeJS.Platform): Promise<ResolvedIdeAppInfo[]> {
    try {
      return await this.scanAndCacheIdeApps(platform);
    } catch {
      // Keep the stale cache available if background discovery fails.
      return this.ideAppsCache.get(platform)?.apps ?? [];
    }
  }

  private async refreshIdeAppsCache(platform: NodeJS.Platform): Promise<ResolvedIdeAppInfo[]> {
    const existingRequest = this.ideAppsRequests.get(platform);
    if (existingRequest) return existingRequest;
    const request = this.scanAndCacheIdeApps(platform);
    this.ideAppsRequests.set(platform, request);
    return request;
  }

  private async scanAndCacheIdeApps(platform: NodeJS.Platform): Promise<ResolvedIdeAppInfo[]> {
    try {
      const apps = await this.scanIdeApps();
      this.ideAppsCache.set(platform, {
        expiresAt: Date.now() + IDE_APPS_CACHE_TTL_MS,
        apps: cloneResolvedIdeApps(apps),
      });
      return apps;
    } finally {
      this.ideAppsRequests.delete(platform);
    }
  }

  private getCachedIdeApp(ideId: string): ResolvedIdeAppInfo | null {
    const cached = this.ideAppsCache.get(process.platform);
    if (!cached) return null;
    const app = cached.apps.find((item) => item.id === ideId);
    return app ? { ...app } : null;
  }

  private updateCachedIdeApp(platform: NodeJS.Platform, app: ResolvedIdeAppInfo): void {
    const cached = this.ideAppsCache.get(platform);
    if (!cached) return;
    this.ideAppsCache.set(platform, {
      expiresAt: cached.expiresAt,
      apps: cached.apps.map((item) => (item.id === app.id ? { ...app } : { ...item })),
    });
  }

  private async scanIdeApps(): Promise<ResolvedIdeAppInfo[]> {
    return mapWithConcurrency(IDE_CATALOG, IDE_APP_RESOLVE_CONCURRENCY, (entry) =>
      this.resolveIdeApp(entry),
    );
  }

  private async resolveIdeApp(entry: IdeCatalogEntry): Promise<ResolvedIdeAppInfo> {
    if (entry.windowsOnly && process.platform !== 'win32') {
      return this.buildUnavailableIde(entry);
    }
    if (process.platform === 'darwin') return this.resolveMacIdeApp(entry);
    if (process.platform === 'win32') return this.resolveWindowsIdeApp(entry);
    return this.resolveUnixIdeApp(entry);
  }

  private async resolveMacIdeApp(entry: IdeCatalogEntry): Promise<ResolvedIdeAppInfo> {
    const appPath = await firstExistingPathConcurrent(
      macApplicationRoots().flatMap((root) =>
        (entry.macAppNames ?? []).map((appName) => path.join(root, appName)),
      ),
    );

    if (appPath) {
      return {
        id: entry.id,
        name: entry.name,
        family: entry.family,
        available: true,
        appPath,
        launchKind: 'mac-app',
        launchTarget: appPath,
      };
    }

    const binaryPath = await this.resolveBinary(entry.binaries);
    if (binaryPath && (await this.isMacBinaryOwnedByIde(entry, binaryPath))) {
      return {
        id: entry.id,
        name: entry.name,
        family: entry.family,
        available: true,
        appPath: binaryPath,
        launchKind: 'binary',
        launchTarget: binaryPath,
      };
    }

    return this.buildUnavailableIde(entry);
  }

  private async isMacBinaryOwnedByIde(
    entry: IdeCatalogEntry,
    binaryPath: string,
  ): Promise<boolean> {
    const appNames = entry.macAppNames ?? [];
    if (appNames.length === 0) return true;
    let resolvedBinaryPath = binaryPath;
    try {
      resolvedBinaryPath = await fs.realpath(binaryPath);
    } catch {
      // Keep the original path and reject it below if it is not inside an app.
    }
    const appPath = findContainingMacApp(resolvedBinaryPath);
    if (!appPath) return false;
    return appNames.includes(path.basename(appPath));
  }

  private async resolveWindowsIdeApp(entry: IdeCatalogEntry): Promise<ResolvedIdeAppInfo> {
    if (entry.id === 'file-explorer') return this.resolveWindowsFileExplorerApp(entry);

    const binaryPath = await this.resolveBinary(entry.binaries);
    if (binaryPath) {
      return {
        id: entry.id,
        name: entry.name,
        family: entry.family,
        available: true,
        appPath: binaryPath,
        launchKind: 'binary',
        launchTarget: binaryPath,
      };
    }

    const appPath =
      (await this.findWindowsRegisteredPresentationApp(entry)) ??
      (await firstExistingPathConcurrent(this.getWindowsIdeCandidatePaths(entry))) ??
      (await this.findWindowsJetBrainsApp(entry));
    if (appPath) {
      return {
        id: entry.id,
        name: entry.name,
        family: entry.family,
        available: true,
        appPath,
        launchKind: 'binary',
        launchTarget: appPath,
      };
    }

    return this.buildUnavailableIde(entry);
  }

  private async findWindowsRegisteredPresentationApp(
    entry: IdeCatalogEntry,
  ): Promise<string | null> {
    if (!isPresentationApp(entry)) return null;
    // App Paths covers per-user/custom/versioned Office installs without a disk-wide scan.
    // https://learn.microsoft.com/en-us/windows/win32/shell/app-registration
    for (const executable of entry.windowsExecutables ?? []) {
      for (const hive of ['HKCU', 'HKLM']) {
        const candidate = await this.findWindowsRegisteredExecutable(hive, executable);
        if (candidate) return candidate;
      }
    }
    return null;
  }

  private async findWindowsRegisteredExecutable(
    hive: string,
    executable: string,
  ): Promise<string | null> {
    for (const view of ['64', '32']) {
      const candidate = await this.readWindowsRegisteredExecutable(hive, executable, view);
      if (candidate) return candidate;
    }
    return null;
  }

  private async readWindowsRegisteredExecutable(
    hive: string,
    executable: string,
    view: string,
  ): Promise<string | null> {
    try {
      const key = `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${executable}`;
      const { stdout } = await execFile('reg.exe', ['query', key, '/ve', `/reg:${view}`], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2_000,
      });
      const value = /REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/u.exec(stdout)?.[1]?.trim();
      if (!value) return null;
      const candidate = value
        .replace(/^"(.*)"$/u, '$1')
        .replace(
          /%([^%]+)%/gu,
          (match, name: string) =>
            Object.entries(process.env).find(
              ([envKey]) => envKey.toLowerCase() === name.toLowerCase(),
            )?.[1] ?? match,
        );
      if (
        path.win32.isAbsolute(candidate) &&
        path.win32.basename(candidate).toLowerCase() === executable.toLowerCase() &&
        (await pathExists(candidate))
      )
        return candidate;
    } catch {
      // A missing registry key/view is normal; keep probing this catalog entry.
    }
    return null;
  }

  private async resolveWindowsFileExplorerApp(entry: IdeCatalogEntry): Promise<ResolvedIdeAppInfo> {
    const binaryPath = await this.resolveBinary(entry.binaries);
    const windowsDir = process.env['WINDIR'] ?? process.env['SystemRoot'];
    const candidates = [
      ...(windowsDir ? [path.win32.join(windowsDir, 'explorer.exe')] : []),
      path.win32.join('C:\\Windows', 'explorer.exe'),
    ];
    const appPath = binaryPath ?? (await firstExistingPathConcurrent(candidates));
    if (!appPath) return this.buildUnavailableIde(entry);
    return {
      id: entry.id,
      name: entry.name,
      family: entry.family,
      available: true,
      appPath,
      launchKind: 'windows-file-manager',
      launchTarget: appPath,
    };
  }

  private async resolveUnixIdeApp(entry: IdeCatalogEntry): Promise<ResolvedIdeAppInfo> {
    const binaryPath = await this.resolveBinary(entry.binaries);
    if (!binaryPath) return this.buildUnavailableIde(entry);
    return {
      id: entry.id,
      name: entry.name,
      family: entry.family,
      available: true,
      appPath: binaryPath,
      launchKind: 'binary',
      launchTarget: binaryPath,
    };
  }

  private buildUnavailableIde(entry: IdeCatalogEntry): ResolvedIdeAppInfo {
    return {
      id: entry.id,
      name: entry.name,
      family: entry.family,
      available: false,
      unavailableReason: IDE_UNAVAILABLE_REASON,
    };
  }

  private async resolveBinary(binaries: string[]): Promise<string | null> {
    for (const binary of binaries) {
      const resolved = await whichBinary(binary);
      if (resolved) return resolved;
    }

    if (process.platform === 'win32') return null;
    const candidates = binaries.flatMap((binary) => [
      path.join('/opt/homebrew/bin', binary),
      path.join('/usr/local/bin', binary),
      path.join('/usr/bin', binary),
      path.join('/snap/bin', binary),
    ]);
    return firstExistingPathConcurrent(candidates);
  }

  private getWindowsIdeCandidatePaths(entry: IdeCatalogEntry): string[] {
    const roots: string[] = [];
    const localAppData = process.env['LOCALAPPDATA'];
    const programFiles = process.env['PROGRAMFILES'];
    const programFilesX86 = process.env['PROGRAMFILES(X86)'];
    if (localAppData) roots.push(path.win32.join(localAppData, 'Programs'));
    if (programFiles) roots.push(programFiles);
    if (programFilesX86) roots.push(programFilesX86);

    const dirs = entry.windowsDirNames ?? [];
    const executables = entry.windowsExecutables ?? [];
    return roots.flatMap((root) =>
      dirs.flatMap((dirName) => executables.map((exe) => path.win32.join(root, dirName, exe))),
    );
  }

  private async findWindowsJetBrainsApp(entry: IdeCatalogEntry): Promise<string | null> {
    if (entry.family !== 'jetbrains') return null;

    const roots: string[] = [];
    const localAppData = process.env['LOCALAPPDATA'];
    const programFiles = process.env['PROGRAMFILES'];
    const programFilesX86 = process.env['PROGRAMFILES(X86)'];
    if (localAppData) roots.push(path.win32.join(localAppData, 'Programs', 'JetBrains'));
    if (programFiles) roots.push(path.win32.join(programFiles, 'JetBrains'));
    if (programFilesX86) roots.push(path.win32.join(programFilesX86, 'JetBrains'));

    const candidates: string[] = [];
    for (const root of roots) {
      candidates.push(...(await this.listWindowsJetBrainsCandidates(root, entry)));
    }
    return firstExistingPathConcurrent(candidates);
  }

  private async listWindowsJetBrainsCandidates(
    root: string,
    entry: IdeCatalogEntry,
  ): Promise<string[]> {
    const dirPrefixes = (entry.windowsDirNames ?? []).map((name) => name.toLowerCase());
    const executables = entry.windowsExecutables ?? [];
    let entries: Array<{ name: string; isDirectory: () => boolean }>;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }
    const candidates: string[] = [];
    for (const item of entries) {
      if (!item.isDirectory()) continue;
      const lowerName = item.name.toLowerCase();
      if (!dirPrefixes.some((prefix) => lowerName.startsWith(prefix))) continue;
      candidates.push(...executables.map((exe) => path.win32.join(root, item.name, 'bin', exe)));
    }
    return candidates;
  }

  private async launchIdeOpenTarget(
    target: IdeOpenTarget,
    entry: IdeCatalogEntry,
    app: ResolvedIdeAppInfo,
  ): Promise<void> {
    if (target.filePath) {
      try {
        await this.launchFileInResolvedIde(target.filePath, entry, app, target.line);
        return;
      } catch (error) {
        if (!target.workspaceRoot || isPresentationApp(entry)) throw error;
      }
    }

    if (target.workspaceRoot) {
      await this.launchWorkspaceInResolvedIde(target.workspaceRoot, entry, app);
      return;
    }

    throw new IdeLauncherError('workspace or path is required', 'VALIDATION_ERROR', 400);
  }

  private async launchFileInResolvedIde(
    filePath: string,
    entry: IdeCatalogEntry,
    app: ResolvedIdeAppInfo,
    line?: number,
  ): Promise<void> {
    if (!app.available || !app.launchTarget || !app.launchKind) {
      throw new IdeLauncherError(`${entry.name} is not available`, 'IDE_APP_UNAVAILABLE', 422);
    }

    // VS Code and Cursor reveal a line only through their CLI
    // `--goto file:line`; other editors keep the plain file argument.
    const gotoArgs = gotoLineArgs(entry, filePath, line);

    if (entry.family === 'ghostty') {
      await this.launchWorkspaceInResolvedIde(path.dirname(filePath), entry, app);
      return;
    }
    if (entry.id === 'finder') {
      await runCommand('open', ['-R', filePath]);
      return;
    }
    if (app.launchKind === 'mac-app') {
      await this.openFileInMacApp(entry, app.launchTarget, filePath, gotoArgs);
      return;
    }
    if (app.launchKind === 'windows-file-manager') {
      await runCommand(app.launchTarget, [`/select,"${filePath}"`], {
        windowsHide: false,
        windowsVerbatimArguments: true,
        ignoreExitCode: true,
      });
      return;
    }
    if (isPresentationApp(entry)) {
      // Office GUI processes may live until the document is closed. A successful
      // launch must not keep the file-open HTTP request waiting for that exit.
      await launchPresentationProcess(app.launchTarget, [filePath]);
    } else {
      await runCommand(app.launchTarget, gotoArgs ?? [filePath]);
    }
  }

  private async openFileInMacApp(
    entry: IdeCatalogEntry,
    appPath: string,
    filePath: string,
    gotoArgs: string[] | null,
  ): Promise<void> {
    if (gotoArgs && (await this.revealLineWithBundledCli(entry, appPath, gotoArgs))) return;
    await runCommand('open', ['-a', appPath, filePath]);
  }

  /**
   * `open -a App --args` is dropped when the app is already running, so reveal
   * the line through the CLI bundled inside the .app, which forwards to the
   * running instance. Returns false (and logs why) when the caller should fall
   * back to opening the file without a line.
   */
  private async revealLineWithBundledCli(
    entry: IdeCatalogEntry,
    appPath: string,
    gotoArgs: string[],
  ): Promise<boolean> {
    const relativeCli = GOTO_LINE_MAC_BUNDLED_CLI[entry.family];
    if (!relativeCli) return false;
    const bundledCli = path.join(appPath, ...relativeCli);
    if (!(await pathExists(bundledCli))) {
      logger.warn(
        { ideId: entry.id, bundledCli },
        'IDE goto-line CLI missing; opening file without a line',
      );
      return false;
    }
    try {
      await execFile(bundledCli, gotoArgs, { timeout: GOTO_LINE_CLI_TIMEOUT_MS });
      return true;
    } catch (error) {
      // Keep the user's file path out of the log: execFile messages embed argv.
      const failure = error as { code?: unknown; killed?: boolean; signal?: unknown };
      logger.warn(
        {
          ideId: entry.id,
          bundledCli,
          reason: failure.killed ? 'timeout' : 'error',
          code:
            typeof failure.code === 'string' || typeof failure.code === 'number'
              ? failure.code
              : undefined,
          signal: typeof failure.signal === 'string' ? failure.signal : undefined,
        },
        'IDE goto-line CLI failed; opening file without a line',
      );
      return false;
    }
  }

  private async launchWorkspaceInResolvedIde(
    workspaceRoot: string,
    entry: IdeCatalogEntry,
    app: ResolvedIdeAppInfo,
  ): Promise<void> {
    if (!app.available || !app.launchTarget || !app.launchKind) {
      throw new IdeLauncherError(`${entry.name} is not available`, 'IDE_APP_UNAVAILABLE', 422);
    }

    if (app.launchKind === 'mac-app') {
      await runCommand('open', ['-a', app.launchTarget, workspaceRoot]);
      return;
    }
    if (app.launchKind === 'windows-file-manager') {
      await runCommand(app.launchTarget, [workspaceRoot], {
        windowsHide: false,
        ignoreExitCode: true,
      });
      return;
    }
    const args =
      entry.family === 'ghostty' ? [`--working-directory=${workspaceRoot}`] : [workspaceRoot];
    await runCommand(app.launchTarget, args);
  }
}

export { IdeLauncherError } from './launch-target.js';
