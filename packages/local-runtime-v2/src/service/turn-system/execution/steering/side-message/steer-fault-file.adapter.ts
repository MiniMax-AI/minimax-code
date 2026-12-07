import { readFile, rename, writeFile } from 'node:fs/promises';

import type { SteerDeliveryFaultKind, SteerDeliveryFaultPort } from '../../../contracts.js';

/**
 * Verification-only steer fault rules, written by the verification tooling
 * into an instance's data dir and named by config `diagnostics.steerFaultFile`.
 *
 * File shape: `{ "rules": [{ "id", "kind", "session", "remaining", "fired" }] }`.
 * `session` is a Session id or `any`; `remaining` counts the deliveries the
 * rule still substitutes. Rules match in file order; each consumption is
 * written back so the tooling can read `fired` and `lastFired`.
 */
const FAULT_KINDS: ReadonlySet<string> = new Set<SteerDeliveryFaultKind>([
  'turn-ended',
  'closing',
  'continuation-unavailable',
  'ingress-conflict',
  'undeliverable',
]);

interface SteerFaultRule {
  readonly id?: unknown;
  readonly kind?: unknown;
  readonly session?: unknown;
  readonly remaining?: unknown;
  readonly fired?: unknown;
  readonly [key: string]: unknown;
}

export interface SteerFaultFileOptions {
  /** Read at every consumption; undefined keeps the port inert without touching the disk. */
  readonly filePath: () => string | undefined;
  readonly nowMs?: () => number;
  readonly onError?: (error: unknown) => void;
}

export function createSteerFaultFilePort(options: SteerFaultFileOptions): SteerDeliveryFaultPort {
  let tail: Promise<void> = Promise.resolve();
  return {
    consume: async (target) => {
      const filePath = options.filePath();
      if (!filePath) return undefined;
      // Serialize in-process consumers so one rule count is never spent twice.
      const previous = tail;
      let release!: () => void;
      tail = new Promise((resolve) => {
        release = resolve;
      });
      try {
        await previous;
        return await consumeRule(filePath, target, options);
      } finally {
        release();
      }
    },
  };
}

interface FaultDocument {
  readonly rules?: unknown;
  readonly [key: string]: unknown;
}

async function consumeRule(
  filePath: string,
  target: { readonly sessionId: string; readonly turnId: string },
  options: SteerFaultFileOptions,
): Promise<SteerDeliveryFaultKind | undefined> {
  const document = await readDocument(filePath, options);
  const rules = Array.isArray(document?.rules) ? (document.rules as SteerFaultRule[]) : [];
  const index = rules.findIndex((rule) => matches(rule, target.sessionId));
  const rule = rules[index];
  if (!document || !rule) return undefined;
  const nextRules = [...rules];
  nextRules[index] = {
    ...rule,
    remaining: (rule.remaining as number) - 1,
    fired: (typeof rule.fired === 'number' ? rule.fired : 0) + 1,
    lastFired: {
      sessionId: target.sessionId,
      turnId: target.turnId,
      atMs: (options.nowMs ?? Date.now)(),
    },
  };
  // A rule whose count cannot be written back must not fire, or it would fire forever.
  if (!(await writeDocument(filePath, { ...document, rules: nextRules }, options)))
    return undefined;
  return rule.kind as SteerDeliveryFaultKind;
}

async function readDocument(
  filePath: string,
  options: SteerFaultFileOptions,
): Promise<FaultDocument | undefined> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as FaultDocument;
  } catch (error) {
    if (!isMissingFile(error)) options.onError?.(error);
    return undefined;
  }
}

async function writeDocument(
  filePath: string,
  document: FaultDocument,
  options: SteerFaultFileOptions,
): Promise<boolean> {
  try {
    const temporary = `${filePath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`);
    await rename(temporary, filePath);
    return true;
  } catch (error) {
    options.onError?.(error);
    return false;
  }
}

function matches(rule: SteerFaultRule, sessionId: string): boolean {
  return (
    typeof rule.kind === 'string' &&
    FAULT_KINDS.has(rule.kind) &&
    typeof rule.remaining === 'number' &&
    rule.remaining > 0 &&
    (rule.session === 'any' || rule.session === sessionId)
  );
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}
