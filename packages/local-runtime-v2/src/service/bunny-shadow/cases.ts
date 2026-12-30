/**
 * 工单回放用例 (bunny-ticket-replay/v1, built by the Skill bunny-ticket-replay) under
 * <shadow root>/cases/<id>/: case.json, case/ (grading.json, environment.json, ticket.md …) and
 * data/, the dataDir the conversation is replayed from. This side only reads them. Fields the
 * Skill adds for the panel (ticket link, one-line problem, expected behaviour) are read under
 * several names and fall back to what older cases already hold.
 */
import { existsSync } from 'node:fs';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import { isPathInside } from '@mavis/shared/local-runtime-paths';

import { BunnyShadowError } from './contracts.js';

const CASES_DIR = 'cases';
/** The same schema and fork point fields the loop CLI reads (scripts/bunny-shadow/loop/inputs.mjs). */
const CASE_SCHEMA = 'bunny-ticket-replay/v1';
/** Cases built before the Skill was renamed (bunny-ticket-case → bunny-ticket-replay) still read. */
const LEGACY_CASE_SCHEMAS: readonly unknown[] = ['bunny-ticket-case/v1'];
const CASE_ID = /^[A-Za-z0-9_-]{1,80}$/u;
const MAX_CASES = 200;
const MAX_TEXT = 2000;
const MAX_LABEL = 40;
const MAX_CASE_BYTES = 1024 * 1024;

type Json = Record<string, unknown>;

/** One grading check as the panel names it; `id` matches the loop grader's check id. */
interface ShadowCaseCheck {
  readonly id: string;
  /** Short name for a column header, e.g. 续派原任务. */
  readonly label: string;
  readonly desc?: string;
}

/** A case as the settings page lists it and as experiment.json `case` keeps it. */
export interface ShadowCaseSummary {
  readonly caseId: string;
  readonly ticket: string;
  readonly ticketUrl?: string;
  /** What went wrong, in one line. */
  readonly problem?: string;
  /** What Bunny should have done instead. */
  readonly expected?: string;
  readonly environment: {
    readonly model?: string;
    readonly thinking?: string;
    readonly locale?: string;
  };
  /** turn: the whole fork turn is graded; first-step: only Bunny's first action. */
  readonly mode: 'turn' | 'first-step';
  readonly sessionId: string;
  readonly forkAfterMsgId: string;
  readonly checks: readonly ShadowCaseCheck[];
  readonly updatedAtMs?: number;
}

/** A case resolved for a run: where its files are. */
export interface ShadowCase extends ShadowCaseSummary {
  readonly dir: string;
  readonly dataDir: string;
  /** Step snapshots the Skill kept next to data/ (<data>-bunny-shadow/step-snapshots/steps). */
  readonly stepSnapshotDir?: string;
}

const isObject = (value: unknown): value is Json =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function at(object: unknown, path: string): unknown {
  let value = object;
  for (const key of path.split('.')) {
    if (!isObject(value)) return undefined;
    value = value[key];
  }
  return value;
}

/** The first non-empty string among these paths, trimmed and clipped. */
function firstText(object: unknown, paths: readonly string[], max = MAX_TEXT): string | undefined {
  for (const path of paths) {
    const value = at(object, path);
    const text = typeof value === 'string' ? value.trim() : '';
    if (text) return text.length > max ? `${text.slice(0, max)}…` : text;
  }
  return undefined;
}

const httpUrl = (value: string | undefined) =>
  value && /^https?:\/\/\S+$/u.test(value) ? value : undefined;

async function readJson(path: string): Promise<Json | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_CASE_BYTES) return undefined;
    const value = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

async function readText(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return info.isFile() && info.size <= MAX_CASE_BYTES ? await readFile(path, 'utf8') : '';
  } catch {
    return '';
  }
}

/** `- 工单「结论」：…` (or 详情) in ticket.md, the one line older cases have. */
function ticketLine(ticketMd: string, field: string): string | undefined {
  const match = new RegExp(`工单「${field}」[:：]\\s*(.+)`, 'u').exec(ticketMd);
  return match?.[1]?.trim() || undefined;
}

/** A description shortened for a column header, without the session and message ids it names. */
function shortLabel(text: string): string {
  const plain = text.replace(/\s*\b(?:mvs|msg|session)[-_][\w-]{6,}\s*/gu, '').trim() || text;
  return plain.length > MAX_LABEL ? `${plain.slice(0, MAX_LABEL)}…` : plain;
}

/**
 * The checks the loop grader runs (case.json grading.checks), named from grading.json where it
 * describes the same id.
 */
function caseChecks(kase: Json, grading: Json | undefined): ShadowCaseCheck[] {
  const described = new Map<string, Json>();
  for (const item of Array.isArray(grading?.checks) ? grading.checks : []) {
    if (isObject(item) && typeof item.id === 'string') described.set(item.id, item);
  }
  const checks = at(kase, 'grading.checks');
  return (Array.isArray(checks) ? checks : []).flatMap((item) => {
    if (!isObject(item) || typeof item.id !== 'string') return [];
    const about = described.get(item.id);
    const desc = firstText(about, ['desc']) ?? firstText(item, ['desc', 'note']);
    const label = firstText(item, ['label', 'title'], MAX_LABEL) ??
      firstText(about, ['label', 'title'], MAX_LABEL) ??
      (desc ? shortLabel(desc) : item.id);
    return [{ id: item.id, label, ...(desc ? { desc } : {}) }];
  });
}

/** What Bunny should have done: the case's own words, else the scored checks' descriptions. */
function expectedOf(kase: Json, grading: Json | undefined, checks: readonly ShadowCaseCheck[]) {
  const own =
    firstText(kase, ['expected', 'expectedBehavior', 'ui.expected', 'display.expected']) ??
    firstText(grading, ['expected', 'expectedBehavior']);
  if (own) return own;
  const scored = new Set(
    (Array.isArray(grading?.checks) ? grading.checks : [])
      .filter((item) => isObject(item) && item.scored !== false)
      .map((item) => (item as Json).id),
  );
  const lines = checks.filter((check) => scored.has(check.id) || !grading).flatMap((check) =>
    check.desc ? [check.desc] : [],
  );
  return lines.length ? lines.join('；') : undefined;
}

function modelName(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  return firstText(value, ['id', 'model', 'value']);
}

async function mtimeOf(path: string): Promise<number | undefined> {
  try {
    return Math.round((await stat(path)).mtimeMs);
  } catch {
    return undefined;
  }
}

function replayAnchor(id: string, replay: Json) {
  const sessionId = firstText(replay, ['sessionId']);
  const forkAfterMsgId = firstText(replay, ['turn.forkAfterMsgId']);
  if (!sessionId || !forkAfterMsgId)
    throw new BunnyShadowError(`case ${id}: replay.sessionId and replay.turn.forkAfterMsgId are required`, 409);
  return { sessionId, forkAfterMsgId };
}

/** Ticket number, link and one-line problem. */
function ticketFields(id: string, kase: Json, environment: Json | undefined, ticketMd: string) {
  const ticket = firstText(kase, ['ticket', 'ui.ticket']) ?? firstText(environment, ['ticket']) ?? id;
  const ticketUrl = httpUrl(
    firstText(kase, ['ticketUrl', 'ticketLink', 'ui.ticketUrl', 'display.ticketUrl', 'links.ticket', 'feishuUrl']) ??
      firstText(environment, ['ticketUrl']),
  );
  const problem =
    firstText(kase, ['problem', 'summary', 'ui.problem', 'display.problem', 'title']) ??
    ticketLine(ticketMd, '结论') ??
    ticketLine(ticketMd, '详情');
  return { ticket, ...(ticketUrl ? { ticketUrl } : {}), ...(problem ? { problem } : {}) };
}

function environmentOf(replay: Json, environment: Json | undefined): ShadowCaseSummary['environment'] {
  const model = modelName(replay.model) ?? firstText(environment, ['fields.model.value']);
  const thinking =
    firstText(replay, ['model.thinking', 'thinking']) ?? firstText(environment, ['fields.thinking.value']);
  const locale = firstText(replay, ['locale']) ?? firstText(environment, ['fields.locale.value']);
  return {
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    ...(locale ? { locale } : {}),
  };
}

async function summarize(id: string, dir: string, kase: Json): Promise<ShadowCaseSummary> {
  if (kase.schema !== CASE_SCHEMA && !LEGACY_CASE_SCHEMAS.includes(kase.schema))
    throw new BunnyShadowError(`case ${id}: schema is not ${CASE_SCHEMA}`, 409);
  const [grading, environment, ticketMd, updatedAtMs] = await Promise.all([
    readJson(join(dir, 'case', 'grading.json')),
    readJson(join(dir, 'case', 'environment.json')),
    readText(join(dir, 'case', 'ticket.md')),
    mtimeOf(join(dir, 'case.json')),
  ]);
  const replay = isObject(kase.replay) ? kase.replay : {};
  const anchor = replayAnchor(id, replay);
  const checks = caseChecks(kase, grading);
  const expected = expectedOf(kase, grading, checks);
  return {
    caseId: id,
    ...ticketFields(id, kase, environment, ticketMd),
    ...(expected ? { expected } : {}),
    environment: environmentOf(replay, environment),
    mode: replay.mode === 'turn' ? 'turn' : 'first-step',
    ...anchor,
    checks,
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
  };
}

export function casesDir(shadowRoot: string): string {
  return join(shadowRoot, CASES_DIR);
}

/** Every readable case, newest first; one that cannot be read is left out. */
export async function listCases(shadowRoot: string): Promise<ShadowCaseSummary[]> {
  let names: string[];
  try {
    names = (await readdir(casesDir(shadowRoot), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && CASE_ID.test(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const cases: ShadowCaseSummary[] = [];
  for (const name of names.sort().slice(0, MAX_CASES)) {
    const dir = join(casesDir(shadowRoot), name);
    const kase = await readJson(join(dir, 'case.json'));
    if (!kase) continue;
    try {
      cases.push(await summarize(name, dir, kase));
    } catch {
      // A case without a fork point cannot be run; the Skill's own checks report it.
    }
  }
  return cases.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0));
}

/** One case with the directories a run reads; its data/ must stay inside the case. */
export async function readCase(shadowRoot: string, caseId: string): Promise<ShadowCase> {
  if (!CASE_ID.test(caseId)) throw new BunnyShadowError('invalid case id', 400);
  const dir = join(casesDir(shadowRoot), caseId);
  const kase = await readJson(join(dir, 'case.json'));
  if (!kase) throw new BunnyShadowError(`case ${caseId} not found`, 404);
  const summary = await summarize(caseId, dir, kase);
  const realDir = await realpath(dir);
  const relData = firstText(kase, ['replay.sourceDataDir']) ?? 'data';
  let dataDir: string;
  try {
    dataDir = await realpath(resolve(realDir, relData));
  } catch {
    throw new BunnyShadowError(`case ${caseId} has no ${relData}/`, 409);
  }
  if (!isPathInside(realDir, dataDir)) throw new BunnyShadowError(`case ${caseId}: data leaves the case`, 400);
  if (!existsSync(join(dataDir, 'config.yaml')))
    throw new BunnyShadowError(`case ${caseId}: ${relData}/config.yaml not found`, 409);
  const snapshots = `${dataDir}-bunny-shadow${sep}step-snapshots`;
  return {
    ...summary,
    dir: realDir,
    dataDir,
    ...(existsSync(join(snapshots, 'steps')) ? { stepSnapshotDir: snapshots } : {}),
  };
}

/**
 * An experiment with the case it belongs to: the one experiment.json keeps (made from the panel),
 * else the case whose data/ it was sliced from (made by the case's own run-loop.sh).
 */
export function withExperimentCase(
  experiment: unknown,
  shadowRoot: string,
  cases: readonly ShadowCaseSummary[],
): unknown {
  if (!isObject(experiment) || isObject(experiment.case)) return experiment;
  const source = firstText(experiment, ['source.sourceDataDir', 'configSourceDataDir']);
  const prefix = casesDir(shadowRoot) + sep;
  if (!source?.startsWith(prefix)) return experiment;
  const caseId = source.slice(prefix.length).split(/[\\/]/u)[0];
  const kase = cases.find((item) => item.caseId === caseId);
  if (!kase) return experiment;
  return { ...experiment, case: { ...kase, dir: join(casesDir(shadowRoot), kase.caseId) } };
}

/** What experiment.json keeps of the case it was run from (no local paths but the case dir). */
export function experimentCase(kase: ShadowCase): ShadowCaseSummary & { readonly dir: string } {
  const summary: ShadowCaseSummary = {
    caseId: kase.caseId,
    ticket: kase.ticket,
    ...(kase.ticketUrl ? { ticketUrl: kase.ticketUrl } : {}),
    ...(kase.problem ? { problem: kase.problem } : {}),
    ...(kase.expected ? { expected: kase.expected } : {}),
    environment: kase.environment,
    mode: kase.mode,
    sessionId: kase.sessionId,
    forkAfterMsgId: kase.forkAfterMsgId,
    checks: kase.checks,
    ...(kase.updatedAtMs !== undefined ? { updatedAtMs: kase.updatedAtMs } : {}),
  };
  return { ...summary, dir: kase.dir };
}
