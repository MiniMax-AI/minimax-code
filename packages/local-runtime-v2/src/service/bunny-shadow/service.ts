/**
 * Developer Tools 影子 Bunny (CONTRACT.md §9): lists Bunny conversations and their fork points,
 * starts experiments through shadow.mjs, and reads back what the runs wrote under the shadow root.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { isPathInside } from '@mavis/shared/local-runtime-paths';

import {
  BunnyShadowError,
  type BunnyShadowErrorStatus,
  type CreateShadowExperimentRequest,
  type ShadowCli,
  type ShadowMessageReader,
  type ShadowSessionReader,
  type ShadowSessionSummary,
} from './contracts.js';
import { listSteps } from '../bunny-step-snapshot/index.js';
import { checkVersionOverrides, checkVersionPatches } from '../bunny-variant/index.js';
import {
  casesDir,
  experimentCase,
  listCases,
  readCase,
  withExperimentCase,
  type ShadowCase,
  type ShadowCaseSummary,
} from './cases.js';
import { attachStepSnapshots, beforeFork, forkPoints } from './fork-points.js';
import { GRADES_PER_READ, runGrade, type GradeBudget } from './grades.js';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const MESSAGE_PAGE = 200;
const MAX_HISTORY_MESSAGES = 20_000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_VERSIONS = 8;
const MAX_TITLE_CHARS = 200;
const MSG_ID_MAX_CHARS = 200;
/** The settings page lists at most this many snapshot-backed fork points, newest last. */
const SNAPSHOT_FORK_POINTS = 20;
const RESPONDERS = new Set(['stub', 'manual']);
/** How long a run made from the panel waits for the user after Bunny goes quiet (30 min). */
const AWAIT_USER_MS = 30 * 60 * 1000;
/**
 * Both go to the respond command as one argv entry; Windows caps a whole command line at 32K
 * characters, so each stays well under that.
 */
const MAX_SAY_CHARS = 16 * 1024;
const MAX_ANSWERS_JSON_CHARS = 16 * 1024;
/**
 * Run states a person can speak in: the shadow host is up. A running run takes words only once the
 * fork message went out (messageSentAtMs); before that the shadow is still being set up.
 */
const REPLY_STATES = new Set(['running', 'waiting']);
const MAX_PATH_CHARS = 4096;
const MAX_QUERY_CHARS = 200;
const MAX_VERSION_NAME = 60;
const MAX_PROMPT_CHARS = 1024 * 1024;
/** A branch, commit or ":worktree"; never an option or a range. */
const REF_PATTERN = /^(?::worktree|[\w./@{}~^+][\w./@{}~^+-]{0,199})$/u;
/** Saved versions of a packaged build, under the shadow root. */
const SAVED_DIR = 'prompt-versions';
const PROMPT_SOURCE_FAILURE = /prompt-source (invalid|missing|conflict): ([\s\S]*)$/u;
const PROMPT_SOURCE_STATUS: Readonly<Record<string, BunnyShadowErrorStatus>> = {
  missing: 404,
  conflict: 409,
};

export interface BunnyShadowServiceDeps {
  /** The dataDir this runtime serves; the shadow copies nothing from it but config. */
  readonly dataDir: string;
  /** Shadow root, never inside dataDir. */
  readonly root: string;
  readonly sessions: ShadowSessionReader;
  readonly messages: ShadowMessageReader;
  readonly cli?: ShadowCli;
  /** The signed-in app's login, handed to the run only as a fallback (CONTRACT.md §6). */
  readonly authContext?: () => { readonly accessToken?: string } | null | undefined;
  /** This app's build env and region; the run follows them when dataDir holds no login files. */
  readonly runtimeEnv?: () => { readonly buildEnv: string; readonly region: string };
  /** Bunny step snapshots (src/service/bunny-step-snapshot); absent: fork points carry none. */
  readonly stepSnapshotDir?: string;
  readonly nowMs: () => number;
}

type Json = Record<string, unknown>;

/** Run states with something to read live: the shadow host is up, or its result is on the way. */
const LIVE_STATES = new Set(['starting', 'running', 'waiting', 'collecting']);

function checkId(value: string, name: string): string {
  if (!ID_PATTERN.test(value)) throw new BunnyShadowError(`invalid ${name}`, 400);
  return value;
}

function positiveInt(value: unknown, name: string, max: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max)
    throw new BunnyShadowError(`${name} must be an integer from 1 to ${max}`, 400);
  return value;
}

function optionalText(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new BunnyShadowError(`${name} must be a string`, 400);
  return value.trim() || undefined;
}

function readAnchor(body: Json): { sessionId: string; forkAfterMsgId: string } {
  const sessionId = optionalText(body.session_id, 'session_id');
  const forkAfterMsgId = optionalText(body.fork_after_msg_id, 'fork_after_msg_id');
  if (!sessionId || !forkAfterMsgId)
    throw new BunnyShadowError('session_id and fork_after_msg_id are required', 400);
  return { sessionId, forkAfterMsgId };
}

function readVersions(value: unknown): Json[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new BunnyShadowError('versions is required', 400);
  if (value.length > MAX_VERSIONS)
    throw new BunnyShadowError(`at most ${MAX_VERSIONS} versions`, 400);
  if (!value.every((v) => v && typeof v === 'object' && !Array.isArray(v)))
    throw new BunnyShadowError('each version must be an object', 400);
  // Patches, model and thinking by the first-step preview's rules, so the panel's two paths agree.
  for (const version of value as Json[]) {
    const fail = (message: string) =>
      new BunnyShadowError(`version ${String(version.id)}: ${message}`, 400);
    if (version.kind === 'patch') checkVersionPatches(version.patches, fail);
    checkVersionOverrides(version, fail);
  }
  return value as Json[];
}

function readResponder(value: unknown): string | undefined {
  const responder = optionalText(value, 'responder');
  if (responder && !RESPONDERS.has(responder))
    throw new BunnyShadowError('responder must be stub or manual', 400);
  return responder;
}

function readTitle(value: unknown): string | undefined {
  const title = optionalText(value, 'title');
  if (title && title.length > MAX_TITLE_CHARS)
    throw new BunnyShadowError(`title is longer than ${MAX_TITLE_CHARS} characters`, 400);
  return title;
}

function repoPath(value: string): string {
  const path = value.trim();
  if (!path || path.length > MAX_PATH_CHARS) throw new BunnyShadowError('repo is required', 400);
  return path;
}

function readVersionName(value: unknown): string {
  const name = optionalText(value, 'name');
  if (!name || name.length > MAX_VERSION_NAME || /[\n\r]/u.test(name))
    throw new BunnyShadowError(`name must be 1 to ${MAX_VERSION_NAME} characters on one line`, 400);
  return name;
}

function readSavedPrompt(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_PROMPT_CHARS)
    throw new BunnyShadowError('bunny_prompt is required', 400);
  return value;
}

function readOrigin(value: unknown): Json | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new BunnyShadowError('from must be an object', 400);
  return value as Json;
}

/** The POST /prompt-versions body: a name, the prompt and where it came from. */
export function validateSaveRequest(body: Json): {
  readonly name: string;
  readonly prompt: string;
  readonly from?: Json;
} {
  const name = readVersionName(body.name);
  const prompt = readSavedPrompt(body.bunny_prompt);
  const from = readOrigin(body.from);
  return { name, prompt, ...(from ? { from } : {}) };
}

/**
 * The POST /experiments body (snake_case) checked into the service's request shape. A run from a
 * 工单用例 (case_id) takes its fork point from the case; session_id and fork_after_msg_id may be left out.
 */
function readCaseAnchor(body: Json) {
  const caseId = optionalId(body.case_id, 'case_id');
  if (!caseId) return readAnchor(body);
  return {
    sessionId: optionalText(body.session_id, 'session_id') ?? '',
    forkAfterMsgId: optionalText(body.fork_after_msg_id, 'fork_after_msg_id') ?? '',
    caseId,
  };
}

export function validateCreateRequest(body: Json): CreateShadowExperimentRequest {
  const anchor = readCaseAnchor(body);
  const versions = readVersions(body.versions);
  const message = optionalText(body.message, 'message');
  const title = readTitle(body.title);
  const responder = readResponder(body.responder);
  const repeats = positiveInt(body.repeats, 'repeats', 20);
  const concurrency = positiveInt(body.concurrency, 'concurrency', 8);
  const wallClockMs = positiveInt(body.wall_clock_ms, 'wall_clock_ms', 24 * 60 * 60 * 1000);
  const awaitUserMs = positiveInt(body.await_user_ms, 'await_user_ms', 24 * 60 * 60 * 1000);
  return {
    ...anchor,
    ...(title ? { title } : {}),
    versions,
    ...(message ? { message } : {}),
    ...(repeats ? { repeats } : {}),
    ...(concurrency ? { concurrency } : {}),
    ...(responder ? { responder } : {}),
    ...(wallClockMs ? { wallClockMs } : {}),
    ...(awaitUserMs ? { awaitUserMs } : {}),
  };
}

/** The POST .../say body: what the user says to Bunny. */
export function validateSayRequest(body: Json): { readonly text: string } {
  const text = optionalText(body.text, 'text');
  if (!text) throw new BunnyShadowError('text is required', 400);
  if (text.length > MAX_SAY_CHARS)
    throw new BunnyShadowError(`text is longer than ${MAX_SAY_CHARS} characters`, 400);
  return { text };
}

export interface ShadowAnswerRequest {
  readonly requestId: string;
  readonly agent?: string;
  readonly sessionId?: string;
  readonly answers: readonly unknown[];
}

/** The POST .../answer body: the questionnaire reply payload (request_id and answers). */
export function validateAnswerRequest(body: Json): ShadowAnswerRequest {
  const requestId = optionalText(body.request_id, 'request_id');
  if (!requestId || requestId.length > MSG_ID_MAX_CHARS)
    throw new BunnyShadowError('request_id is required', 400);
  const agent = optionalId(body.agent, 'agent');
  const sessionId = optionalId(body.session_id, 'session_id');
  return {
    requestId,
    ...(agent ? { agent } : {}),
    ...(sessionId ? { sessionId } : {}),
    answers: validateAnswers(body.answers),
  };
}

function optionalId(value: unknown, field: string): string | undefined {
  const id = optionalText(value, field);
  if (id && !ID_PATTERN.test(id)) throw new BunnyShadowError(`invalid ${field}`, 400);
  return id;
}

function validateAnswers(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new BunnyShadowError('answers is required', 400);
  if (JSON.stringify(value).length > MAX_ANSWERS_JSON_CHARS)
    throw new BunnyShadowError('answers is too large', 400);
  return value as unknown[];
}

function panelConcurrency(request: CreateShadowExperimentRequest): number {
  return Math.min(MAX_VERSIONS, Math.max(1, request.versions.length * (request.repeats ?? 1)));
}

function prepareArgs(input: {
  readonly request: CreateShadowExperimentRequest;
  readonly dataDir: string;
  readonly root: string;
  readonly versionsFile: string;
  readonly contextFile?: string;
  readonly stepSnapshots?: string;
}): string[] {
  const { request } = input;
  const args = ['prepare', '--source-data-dir', input.dataDir, '--versions', input.versionsFile];
  args.push('--root', input.root);
  args.push('--session', request.sessionId, '--fork-after', request.forkAfterMsgId);
  const optional: ReadonlyArray<readonly [string, string | number | undefined]> = [
    ['--context', input.contextFile],
    ['--step-snapshots', input.stepSnapshots],
    ['--title', request.title],
    ['--message', request.message],
    ['--repeats', request.repeats],
    // A run waiting for the user keeps its slot, so by default every run of the experiment gets
    // one (up to the version limit) instead of later columns queueing behind the waiting ones.
    ['--concurrency', request.concurrency ?? panelConcurrency(request)],
    ['--responder', request.responder],
    ['--wall-clock-ms', request.wallClockMs],
    // A run started here stays up after the fork turn so the user can go on in the panel.
    ['--await-user-ms', request.awaitUserMs ?? AWAIT_USER_MS],
  ];
  for (const [flag, value] of optional) if (value) args.push(flag, String(value));
  // Only a case passes its snapshot dir: it must have the fork turn's own snapshot, not just the dir.
  if (input.stepSnapshots) args.push('--require-step-snapshot');
  return args;
}

async function readJsonFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function listDir(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Removes files this service wrote; one already gone is fine. */
async function removeQuietly(...paths: readonly (string | undefined)[]): Promise<void> {
  for (const path of paths) {
    if (!path) continue;
    try {
      await unlink(path);
    } catch {
      // Already gone; nothing to tidy.
    }
  }
}

/** A file inside dir; neither `..` nor a symlink can leave it. */
async function fileUnder(
  dir: string,
  relPath: string,
  label: string,
): Promise<{ readonly path: string; readonly content: string }> {
  if (!relPath.trim()) throw new BunnyShadowError('path is required', 400);
  let root: string;
  try {
    root = await realpath(dir);
  } catch {
    throw new BunnyShadowError(`${label} does not exist`, 404);
  }
  const target = resolve(root, relPath);
  if (!isPathInside(root, target)) throw new BunnyShadowError(`path leaves ${label}`, 400);
  let real: string;
  try {
    real = await realpath(target);
  } catch {
    throw new BunnyShadowError(`${relPath} not found`, 404);
  }
  if (!isPathInside(root, real)) throw new BunnyShadowError(`path leaves ${label}`, 400);
  const info = await stat(real);
  if (!info.isFile()) throw new BunnyShadowError(`${relPath} is not a file`, 400);
  if (info.size > MAX_FILE_BYTES) throw new BunnyShadowError(`${relPath} is too large`, 409);
  return { path: relPath, content: await readFile(real, 'utf8') };
}

export class BunnyShadowService {
  constructor(private readonly deps: BunnyShadowServiceDeps) {}

  async listSessions(): Promise<{ readonly sessions: readonly ShadowSessionSummary[] }> {
    const records = await this.deps.sessions.list({
      agentName: 'bunny',
      sessionType: 'root',
      includeHidden: true,
    });
    return {
      sessions: records
        .filter((record) => !record.sessionKind || record.sessionKind === 'conversation')
        .map((record) => ({
          session_id: record.sessionId,
          ...(record.title ? { title: record.title } : {}),
          archived: record.archived,
          created_at: record.createdAtMs,
          updated_at: record.updatedAtMs,
        }))
        .sort((a, b) => b.updated_at - a.updated_at),
    };
  }

  /**
   * Fork points of one conversation, each with the step snapshot a light fork there would use.
   * `snapshotsOnly`: only points that have one, the last SNAPSHOT_FORK_POINTS of them.
   */
  async forkPoints(
    sessionId: string,
    options: { readonly snapshotsOnly?: boolean } = {},
  ): Promise<{
    readonly fork_points: ReturnType<typeof forkPoints>;
    readonly step_snapshots: { readonly available: boolean; readonly kept: number };
  }> {
    const steps = this.stepManifests(sessionId);
    const points = attachStepSnapshots(forkPoints(await this.history(sessionId)), steps, sessionId);
    return {
      fork_points: options.snapshotsOnly
        ? points.filter((point) => point.snapshot).slice(-SNAPSHOT_FORK_POINTS)
        : points,
      step_snapshots: { available: this.deps.stepSnapshotDir !== undefined, kept: steps.length },
    };
  }

  /** Kept steps of this conversation; an unreadable snapshot dir reads as none. */
  private stepManifests(sessionId: string): ReturnType<typeof listSteps> {
    if (!this.deps.stepSnapshotDir) return [];
    try {
      return listSteps(this.deps.stepSnapshotDir).filter((step) => step.sessionId === sessionId);
    } catch {
      return [];
    }
  }

  /**
   * The Bunny prompt the original version would run with when forked after this message
   * (shadow.mjs baseline): what was really sent to the model at that turn when it was recorded.
   */
  async promptAtFork(
    sessionId: string,
    forkAfterMsgId: string,
  ): Promise<{ readonly baseline: unknown }> {
    checkId(sessionId, 'session id');
    if (!forkAfterMsgId.trim() || forkAfterMsgId.length > MSG_ID_MAX_CHARS)
      throw new BunnyShadowError('invalid fork message id', 400);
    const cli = this.cli();
    try {
      return {
        baseline: await cli.runJson([
          'baseline',
          '--source-data-dir',
          this.deps.dataDir,
          '--session',
          sessionId,
          '--fork-after',
          forkAfterMsgId,
        ]),
      };
    } catch (error) {
      throw new BunnyShadowError(`reading the prompt failed: ${(error as Error).message}`, 404);
    }
  }

  /** This repo and its other worktrees, where a version can be read from. */
  async promptRepos(): Promise<unknown> {
    // The shadow's own checkouts live under this root; the script hides them from the list.
    return this.promptSource(['prompt-repos', '--root', this.deps.root]);
  }

  /** Branches and the commits that changed Bunny's prompt in a repo, filtered by query. */
  async promptRefs(repo: string, query: string): Promise<unknown> {
    if (query.length > MAX_QUERY_CHARS) throw new BunnyShadowError('query is too long', 400);
    const trimmed = query.trim();
    return this.promptSource([
      'prompt-refs',
      '--repo',
      repoPath(repo),
      ...(trimmed ? [`--query=${trimmed}`] : []),
    ]);
  }

  /** Bunny's prompt at a branch or commit of a repo, or its working tree (":worktree"). */
  async gitPrompt(repo: string, ref: string): Promise<{ readonly prompt: unknown }> {
    if (!REF_PATTERN.test(ref) || ref.includes('..'))
      throw new BunnyShadowError('ref must be a branch or commit', 400);
    return {
      prompt: await this.promptSource(['git-prompt', '--repo', repoPath(repo), `--ref=${ref}`]),
    };
  }

  /**
   * The saved versions: in a checkout, in the repo (scripts/bunny-shadow/prompt-versions); in a
   * packaged build, under the shadow root (app.asar cannot be written to).
   */
  async savedPrompts(): Promise<unknown> {
    return this.promptSource(['saved-prompts']);
  }

  /** Saves a version under its name; a name already taken answers 409. */
  async savePrompt(request: ReturnType<typeof validateSaveRequest>): Promise<{ saved: unknown }> {
    const requestsDir = join(this.deps.root, 'requests');
    await mkdir(requestsDir, { recursive: true });
    const input = join(
      requestsDir,
      `${this.deps.nowMs()}-${randomBytes(3).toString('hex')}.save-prompt.json`,
    );
    await writeFile(input, JSON.stringify(request));
    try {
      return { saved: await this.promptSource(['save-prompt', '--input', input]) };
    } finally {
      await removeQuietly(input);
    }
  }

  /** Runs a prompt-source command; its refusals become 400, 404 or 409 with the reason. */
  private async promptSource(args: string[]): Promise<unknown> {
    const cli = this.cli();
    try {
      // Used only when the script runs from app.asar; a checkout saves into the repo.
      return await cli.runJson(args, { BUNNY_SHADOW_SAVED_DIR: join(this.deps.root, SAVED_DIR) });
    } catch (error) {
      const message = (error as Error).message;
      const refused = PROMPT_SOURCE_FAILURE.exec(message);
      if (!refused) throw new BunnyShadowError(`${args[0]} failed: ${message}`, 409);
      const status = PROMPT_SOURCE_STATUS[refused[1] ?? ''] ?? 400;
      throw new BunnyShadowError((refused[2] ?? '').trim(), status);
    }
  }

  /** The whole display history of one conversation, oldest first. */
  private async history(sessionId: string): Promise<Json[]> {
    const pages: (readonly Json[])[] = [];
    let before: string | undefined;
    let total = 0;
    for (;;) {
      const page = await this.deps.messages.list(sessionId, {
        limit: MESSAGE_PAGE,
        ...(before ? { before } : {}),
      });
      pages.unshift(page.messages);
      total += page.messages.length;
      if (!page.hasMore || !page.nextCursor || total >= MAX_HISTORY_MESSAGES) break;
      before = page.nextCursor;
    }
    return pages.flat();
  }

  private experimentsDir(): string {
    return join(this.deps.root, 'experiments');
  }

  private experimentDir(id: string): string {
    return join(this.experimentsDir(), checkId(id, 'experiment id'));
  }

  /** Runs of an experiment; those of a 工单用例 experiment carry their grade once there is one. */
  private async runsOf(
    experimentDir: string,
    experiment: unknown,
    budget: GradeBudget,
  ): Promise<unknown[]> {
    const caseDir = this.caseDirOf(experiment);
    const runs: unknown[] = [];
    for (const versionId of (await listDir(join(experimentDir, 'runs'))).sort()) {
      const ns = (await listDir(join(experimentDir, 'runs', versionId)))
        .filter((n) => /^\d+$/.test(n))
        .sort((a, b) => Number(a) - Number(b));
      for (const n of ns) {
        const runDir = join(experimentDir, 'runs', versionId, n);
        const run = (await readJsonFile(join(runDir, 'run.json'))) as Json | undefined;
        if (!run) continue;
        const grade = caseDir
          ? await runGrade({ runDir, run, caseDir, cli: this.deps.cli, budget })
          : undefined;
        runs.push(grade ? { ...run, grade } : run);
      }
    }
    return runs;
  }

  /**
   * The case directory an experiment was run from: its case id under this shadow's cases/.
   * undefined for a case without checks, so its runs are not sent to a grading that must fail.
   */
  private caseDirOf(experiment: unknown): string | undefined {
    const kase = (experiment as { case?: { caseId?: unknown; checks?: unknown } } | undefined)
      ?.case;
    const caseId = kase?.caseId;
    if (typeof caseId !== 'string' || !ID_PATTERN.test(caseId)) return undefined;
    if (!Array.isArray(kase?.checks) || kase.checks.length === 0) return undefined;
    return join(casesDir(this.deps.root), caseId);
  }

  async listExperiments(): Promise<{ readonly experiments: readonly unknown[] }> {
    const ids = (await listDir(this.experimentsDir())).filter((id) => ID_PATTERN.test(id));
    const experiments: unknown[] = [];
    const budget = { left: GRADES_PER_READ };
    const cases = await listCases(this.deps.root);
    for (const id of ids.sort().reverse()) {
      const dir = this.experimentDir(id);
      const experiment = withExperimentCase(
        await readJsonFile(join(dir, 'experiment.json')),
        this.deps.root,
        cases,
      );
      if (experiment)
        experiments.push({ experiment, runs: await this.runsOf(dir, experiment, budget) });
    }
    return { experiments };
  }

  async getExperiment(
    id: string,
  ): Promise<{ readonly experiment: unknown; readonly runs: unknown[] }> {
    const dir = this.experimentDir(id);
    const kept = await readJsonFile(join(dir, 'experiment.json'));
    if (!kept) throw new BunnyShadowError(`experiment ${id} not found`, 404);
    const experiment = withExperimentCase(kept, this.deps.root, await listCases(this.deps.root));
    const prepared = await readJsonFile(join(dir, 'prepare.json'));
    const runs = await this.runsOf(dir, experiment, { left: GRADES_PER_READ });
    return { experiment, runs, ...(prepared ? { prepare: prepared } : {}) };
  }

  /** The 工单用例 under <shadow root>/cases/, newest first. */
  async listCases(): Promise<{ readonly cases: readonly ShadowCaseSummary[] }> {
    return { cases: await listCases(this.deps.root) };
  }

  /** The prompt the original version would run with at a case's fork point. */
  async casePrompt(caseId: string): Promise<{ readonly baseline: unknown }> {
    const kase = await readCase(this.deps.root, caseId);
    try {
      return {
        baseline: await this.cli().runJson([
          'baseline',
          '--source-data-dir',
          kase.dataDir,
          '--session',
          kase.sessionId,
          '--fork-after',
          kase.forkAfterMsgId,
        ]),
      };
    } catch (error) {
      if (error instanceof BunnyShadowError) throw error;
      throw new BunnyShadowError(`reading the prompt failed: ${(error as Error).message}`, 404);
    }
  }

  private cli(): ShadowCli {
    if (!this.deps.cli)
      throw new BunnyShadowError('shadow.mjs is not available in this build', 501);
    return this.deps.cli;
  }

  /**
   * Writes the app's login for the run to a private temp file. The experiment driver (shadow.mjs
   * run) removes it when its last run is over (AUTH_CONTEXT_TRANSIENT), and this runtime removes it
   * when it sees the driver exit, so it outlives neither.
   */
  private async authFile(): Promise<string | undefined> {
    const token = this.deps.authContext?.();
    if (!token?.accessToken) return undefined;
    const path = join(tmpdir(), `bunny-shadow-auth-${randomBytes(8).toString('hex')}.json`);
    await writeFile(path, JSON.stringify({ version: 1, auth: token }), { mode: 0o600 });
    return path;
  }

  private childEnv(authFile: string | undefined): Record<string, string> | undefined {
    const runtime = this.deps.runtimeEnv?.();
    const env: Record<string, string> = {
      ...(authFile
        ? { BUNNY_SHADOW_AUTH_CONTEXT_FILE: authFile, BUNNY_SHADOW_AUTH_CONTEXT_TRANSIENT: '1' }
        : {}),
      ...(runtime
        ? { BUNNY_SHADOW_BUILD_ENV: runtime.buildEnv, BUNNY_SHADOW_REGION: runtime.region }
        : {}),
    };
    return Object.keys(env).length > 0 ? env : undefined;
  }

  /**
   * The conversation before the fork and the fork time, read through the same history as the
   * fork points; prepare writes them into experiment.json. Rejects a fork message the
   * conversation does not have.
   */
  private async forkContextFile(
    request: CreateShadowExperimentRequest,
    path: string,
  ): Promise<void> {
    const context = beforeFork(await this.history(request.sessionId), request.forkAfterMsgId);
    if (!context)
      throw new BunnyShadowError(
        `fork_after_msg_id ${request.forkAfterMsgId} is not in session ${request.sessionId}`,
        400,
      );
    await writeFile(
      path,
      JSON.stringify({ beforeFork: context.lines, forkAtMs: context.forkAtMs }, null, 2),
    );
  }

  /** The case a request names, with the fork point taken from it; one it contradicts is refused. */
  private async requestCase(
    request: CreateShadowExperimentRequest,
  ): Promise<{ readonly request: CreateShadowExperimentRequest; readonly kase?: ShadowCase }> {
    if (!request.caseId) return { request };
    const kase = await readCase(this.deps.root, request.caseId);
    if (
      (request.sessionId && request.sessionId !== kase.sessionId) ||
      (request.forkAfterMsgId && request.forkAfterMsgId !== kase.forkAfterMsgId)
    )
      throw new BunnyShadowError(`case ${kase.caseId} forks elsewhere`, 400);
    // Without the fork turn's step snapshot the task list is the export-time one: tasks dispatched
    // after the fork would already be in the shadow.
    if (!kase.stepSnapshotDir)
      throw new BunnyShadowError(`case ${kase.caseId} has no step snapshots`, 409);
    return {
      request: { ...request, sessionId: kase.sessionId, forkAfterMsgId: kase.forkAfterMsgId },
      kase,
    };
  }

  /** Keeps what the panel shows of the case in experiment.json, before any run reads it. */
  private async recordCase(experimentDir: string, kase: ShadowCase): Promise<void> {
    const path = join(experimentDir, 'experiment.json');
    const experiment = (await readJsonFile(path)) as Json | undefined;
    if (!experiment) return;
    await writeFile(path, JSON.stringify({ ...experiment, case: experimentCase(kase) }, null, 2));
  }

  async createExperiment(
    asked: CreateShadowExperimentRequest,
  ): Promise<{ readonly experiment_id: string; readonly experiment_dir: string }> {
    const cli = this.cli();
    const { request, kase } = await this.requestCase(asked);
    const requestsDir = join(this.deps.root, 'requests');
    await mkdir(requestsDir, { recursive: true });
    const stem = join(requestsDir, `${this.deps.nowMs()}-${randomBytes(3).toString('hex')}`);
    const versionsFile = `${stem}.versions.json`;
    const contextFile = `${stem}.context.json`;
    let authFile: string | undefined;
    let env: Record<string, string> | undefined;
    let prepared: { readonly experimentId: string; readonly experimentDir: string };
    try {
      await writeFile(versionsFile, JSON.stringify(request.versions, null, 2));
      // A case's conversation is in its own data/, not this runtime's: prepare reads it there.
      if (!kase) await this.forkContextFile(request, contextFile);
      authFile = await this.authFile();
      env = this.childEnv(authFile);
      const source = kase
        ? {
            dataDir: kase.dataDir,
            ...(kase.stepSnapshotDir ? { stepSnapshots: kase.stepSnapshotDir } : {}),
          }
        : { dataDir: this.deps.dataDir, contextFile };
      prepared = await this.prepare(cli, request, { versionsFile, ...source }, env);
      if (kase) await this.recordCase(prepared.experimentDir, kase);
    } catch (error) {
      await removeQuietly(authFile);
      throw error;
    } finally {
      // prepare has read both into experiment.json; nothing after it reads them.
      await removeQuietly(versionsFile, contextFile);
    }
    cli.spawnDetached(
      ['run', '--experiment-dir', prepared.experimentDir],
      join(prepared.experimentDir, 'run.log'),
      { ...(env ? { env } : {}), onExit: () => void removeQuietly(authFile) },
    );
    return { experiment_id: prepared.experimentId, experiment_dir: prepared.experimentDir };
  }

  private async prepare(
    cli: ShadowCli,
    request: CreateShadowExperimentRequest,
    files: {
      readonly versionsFile: string;
      readonly dataDir: string;
      readonly contextFile?: string;
      readonly stepSnapshots?: string;
    },
    env: Record<string, string> | undefined,
  ): Promise<{ readonly experimentId: string; readonly experimentDir: string }> {
    let prepared: { experimentId?: unknown; experimentDir?: unknown };
    try {
      prepared = (await cli.runJson(
        prepareArgs({ request, root: this.deps.root, ...files }),
        env,
      )) as typeof prepared;
    } catch (error) {
      throw new BunnyShadowError(`prepare failed: ${(error as Error).message}`, 400);
    }
    if (typeof prepared?.experimentId !== 'string' || typeof prepared.experimentDir !== 'string')
      throw new BunnyShadowError('prepare returned no experiment', 409);
    return { experimentId: prepared.experimentId, experimentDir: prepared.experimentDir };
  }

  private async runDir(id: string, versionId: string, n: string): Promise<string> {
    checkId(versionId, 'version id');
    if (!/^\d{1,4}$/.test(n)) throw new BunnyShadowError('invalid run number', 400);
    const dir = join(this.experimentDir(id), 'runs', versionId, n);
    if (!(await readJsonFile(join(dir, 'run.json'))))
      throw new BunnyShadowError(`run ${versionId}/${n} of ${id} not found`, 404);
    return dir;
  }

  async runEvents(
    id: string,
    versionId: string,
    n: string,
  ): Promise<{ readonly events: unknown[] }> {
    const dir = await this.runDir(id, versionId, n);
    let text = '';
    try {
      text = await readFile(join(dir, 'events.jsonl'), 'utf8');
    } catch {
      return { events: [] };
    }
    const events = text
      .split('\n')
      .filter((line) => line.trim())
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as unknown];
        } catch {
          return [];
        }
      });
    return { events };
  }

  async runCollect(
    id: string,
    versionId: string,
    n: string,
  ): Promise<{ readonly collect: unknown }> {
    const dir = await this.runDir(id, versionId, n);
    const collect = await readJsonFile(join(dir, 'collect.json'));
    if (!collect) throw new BunnyShadowError('collect.json is not written yet', 404);
    return { collect };
  }

  /** A file inside the run directory; neither `..` nor a symlink can leave it. */
  async runFile(
    id: string,
    versionId: string,
    n: string,
    relPath: string,
  ): Promise<{ readonly path: string; readonly content: string }> {
    return fileUnder(await this.runDir(id, versionId, n), relPath, 'the run directory');
  }

  private actualDir(id: string): string {
    return join(this.experimentDir(id), 'actual');
  }

  /** What really happened after the fork, collected from the source dataDir at prepare time. */
  async actualCollect(id: string): Promise<{ readonly collect: unknown }> {
    const collect = await readJsonFile(join(this.actualDir(id), 'collect.json'));
    if (!collect)
      throw new BunnyShadowError(`what actually happened is not collected for ${id}`, 404);
    return { collect };
  }

  async actualFile(
    id: string,
    relPath: string,
  ): Promise<{ readonly path: string; readonly content: string }> {
    return fileUnder(this.actualDir(id), relPath, 'the actual directory');
  }

  /**
   * A run that is still going, as far as it got: Bunny's messages, the tasks it sent out and the
   * latest tool calls, read without writing anything. null before the run has started and once it
   * finished (its collect is the answer then).
   */
  async runLive(id: string, versionId: string, n: string): Promise<{ readonly live: unknown }> {
    const dir = await this.runDir(id, versionId, n);
    const info = (await readJsonFile(join(dir, 'run.json'))) as { state?: unknown } | undefined;
    if (typeof info?.state !== 'string' || !LIVE_STATES.has(info.state)) return { live: null };
    const result = (await this.cli().runJson(['collect', '--run-dir', dir, '--live'])) as {
      live?: unknown;
    };
    return { live: result?.live ?? null };
  }

  /** The run directory of a run whose shadow host is up; anything else answers 409. */
  private async replyDir(id: string, versionId: string, n: string): Promise<string> {
    const dir = await this.runDir(id, versionId, n);
    const info = (await readJsonFile(join(dir, 'run.json'))) as
      | { state?: unknown; messageSentAtMs?: unknown }
      | undefined;
    const ready =
      typeof info?.state === 'string' &&
      REPLY_STATES.has(info.state) &&
      (info.state === 'waiting' || typeof info.messageSentAtMs === 'number');
    if (!ready)
      throw new BunnyShadowError(`run ${versionId}/${n} is not waiting for the user`, 409);
    return dir;
  }

  /** Runs a respond command for the user; its refusals answer 409 with the reason. */
  private async respond(args: string[]): Promise<unknown> {
    try {
      return await this.cli().runJson(['respond', ...args]);
    } catch (error) {
      if (error instanceof BunnyShadowError) throw error;
      throw new BunnyShadowError(`${args[0]} failed: ${(error as Error).message}`, 409);
    }
  }

  /** The user says something in Bunny's main session of a run (queued while Bunny is busy). */
  async sayRun(id: string, versionId: string, n: string, text: string): Promise<unknown> {
    const dir = await this.replyDir(id, versionId, n);
    return this.respond(['say', '--run-dir', dir, `--text=${text}`]);
  }

  /** The user answers an open questionnaire of a run, Bunny's or a task's. */
  async answerRun(
    id: string,
    versionId: string,
    n: string,
    request: ShadowAnswerRequest,
  ): Promise<unknown> {
    const dir = await this.replyDir(id, versionId, n);
    return this.respond([
      'answer',
      '--run-dir',
      dir,
      `--request-id=${request.requestId}`,
      ...(request.agent ? ['--agent', request.agent] : []),
      ...(request.sessionId ? ['--session', request.sessionId] : []),
      `--answers-json=${JSON.stringify(request.answers)}`,
    ]);
  }

  /** Ends a run that waits for the user: it collects and closes; a busy one is stopped. */
  async finishRun(id: string, versionId: string, n: string): Promise<unknown> {
    const dir = await this.runDir(id, versionId, n);
    return this.cli().runJson(['finish', '--run-dir', dir]);
  }

  async stopRun(id: string, versionId: string, n: string): Promise<unknown> {
    const dir = await this.runDir(id, versionId, n);
    return this.cli().runJson(['stop', '--run-dir', dir]);
  }

  /**
   * Stops every run of an experiment, or of one version (a column) when versionId is given.
   * Queued runs end before they start; running ones lose their shadow host and every task Bunny
   * sent out with it, then collect what they had.
   */
  async stopExperiment(id: string, versionId?: string): Promise<unknown> {
    const dir = this.experimentDir(id);
    if (!(await readJsonFile(join(dir, 'experiment.json'))))
      throw new BunnyShadowError(`experiment ${id} not found`, 404);
    const args = ['stop', '--experiment-dir', dir];
    if (versionId) args.push('--version', checkId(versionId, 'version id'));
    return this.cli().runJson(args);
  }
}
