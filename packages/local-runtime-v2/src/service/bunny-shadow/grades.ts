/**
 * Runs of an experiment made from a 工单用例, graded by the case's checks (shadow.mjs grade). A
 * grade is taken once the fork turn is over (the run waits for the user, or finished) and kept
 * in the run directory as grade.json, so each run is graded once (a pass under older rules is
 * graded again: those could pass a run that failed).
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ShadowCli } from './contracts.js';

const GRADE_FILE = 'grade.json';
/** Grading rules a kept pass must carry (shadow.mjs grade's GRADE_RULES); older passes are redone. */
const GRADE_RULES = 2;
/** shadow.mjs grade runs this many times at most per listing; the rest wait for the next poll. */
export const GRADES_PER_READ = 8;

type Json = Record<string, unknown>;

/** How many gradings one listing may still start. */
export interface GradeBudget {
  left: number;
}

async function readJson(path: string): Promise<Json | undefined> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Json)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The fork turn is over: the run finished, or it waits for the user (a run.waiting event). */
async function forkTurnOver(runDir: string, run: Json): Promise<boolean> {
  if (run.state === 'finished') return true;
  try {
    return (await readFile(join(runDir, 'events.jsonl'), 'utf8')).includes('"run.waiting"');
  } catch {
    return false;
  }
}

/**
 * The grade of one run: the kept one, else a new one when the fork turn is over and the budget
 * allows. undefined while there is none; a failed grading is tried again on a later read.
 */
export async function runGrade(input: {
  readonly runDir: string;
  readonly run: Json;
  readonly caseDir: string;
  readonly cli: ShadowCli | undefined;
  readonly budget: GradeBudget;
}): Promise<Json | undefined> {
  const path = join(input.runDir, GRADE_FILE);
  const kept = await readJson(path);
  // A pass kept from before rules 2 may be a run that failed (an absent check passed on nothing).
  if (kept && !(kept.pass === true && kept.rules !== GRADE_RULES)) return kept;
  if (!input.cli || input.budget.left <= 0 || !(await forkTurnOver(input.runDir, input.run)))
    return kept;
  input.budget.left -= 1;
  try {
    const grade = (await input.cli.runJson([
      'grade',
      '--run-dir',
      input.runDir,
      '--case',
      input.caseDir,
    ])) as Json | undefined;
    if (grade?.ready !== true) return kept;
    await writeFile(path, JSON.stringify(grade, null, 2));
    return grade;
  } catch {
    return kept;
  }
}
