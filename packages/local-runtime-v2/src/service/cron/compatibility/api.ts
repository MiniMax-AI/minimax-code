import {
  type CronConfig,
  type CronConfigUpdate,
  type CronLoadResult,
  type CronStorePort,
  type CronTaskResponse,
  type CronTaskState,
} from '@mavis/cron';

import { json, notFound } from '../../../infra/transport/host-http.js';

import { type LocalCronRuntime, type LocalCronRuntimeOptions } from './execution/runtime.js';

import { localCronScheduler } from './execution/runtime-contracts.js';

export async function routeLocalCronApi(input: {
  runtime: LocalCronRuntime;
  listAllSessions: LocalCronRuntimeOptions['listAllSessions'];
  method: string;
  request: Request;
  parts: string[];
}): Promise<Response> {
  await input.runtime.ensureStarted('legacy_cron_route');
  const tail = input.parts.slice(1);
  if (input.method === 'GET' && tail.length === 0) {
    const taskStates = input.runtime.cronConsumerEnabled
      ? input.runtime.registry.listAllTasks()
      : await listStoredCronTasks(input.runtime.cronStore);
    const tasks = taskStates.map(toCronResponse);
    return json({ tasks, count: tasks.length });
  }
  if (input.method === 'GET' && tail.length === 1 && tail[0] === 'sessions') {
    const sessions = await input.listAllSessions(undefined, {
      includeHidden: true,
      includePurposePrefix: 'cron:',
      limit: readPositiveInt(new URL(input.request.url).searchParams.get('limit')) ?? 200,
    });
    return json({
      sessions: sessions.map((session) => ({
        id: session.sessionId,
        agentId: session.agentName,
        purpose: session.purpose,
        title: session.title ?? null,
        status: session.status,
        created_at: session.createdAtMs,
      })),
    });
  }
  return notFound(`/cron/${tail.join('/')}`);
}

function toCronResponse(state: CronTaskState): CronTaskResponse {
  return {
    cronName: state.cronName,
    agentName: state.agentName,
    ...(state.cronId ? { cronId: state.cronId } : {}),
    schedule: state.config.schedule,
    ...(state.config.scheduleType !== 'cron' ? { scheduleType: state.config.scheduleType } : {}),
    ...(state.config.runAtMs !== undefined ? { runAtMs: state.config.runAtMs } : {}),
    ...(state.config.deleteAfterRun !== undefined
      ? { deleteAfterRun: state.config.deleteAfterRun }
      : {}),
    timezone: state.config.timezone,
    enabled: state.enabled,
    prompt: state.config.prompt,
    session: state.config.session,
    delivery: state.config.delivery,
    reportToRoot: false,
    reportToMain: false,
    activeHours: state.config.activeHours,
    status: state.status,
    lastRun: state.lastRun,
    lastResult: state.lastResult,
    lastError: state.lastError,
    nextRun: state.nextRun,
  };
}

export async function listStoredCronTasks(
  store: CronStorePort,
  agentName?: string,
): Promise<CronTaskState[]> {
  const entries = agentName ? await store.listByAgent(agentName) : await store.listAll();
  return entries.map(cronLoadResultToState);
}

export async function getStoredCronTask(
  store: CronStorePort,
  agentName: string,
  cronName: string,
): Promise<CronTaskState | undefined> {
  const entries = await store.listByAgent(agentName);
  const entry = entries.find((candidate) => candidate.cronName === cronName);
  return entry ? cronLoadResultToState(entry) : undefined;
}

export async function createStoredCronTask(
  store: CronStorePort,
  agentName: string,
  cronName: string,
  config: CronConfig,
): Promise<CronTaskState> {
  localCronScheduler.assertSchedulable(config);
  await store.create(agentName, cronName, config);
  return (
    (await getStoredCronTask(store, agentName, cronName)) ??
    cronLoadResultToState({
      agentName,
      cronName,
      config,
      configPath: await store.configPath(agentName, cronName),
    })
  );
}

export async function updateStoredCronTask(
  store: CronStorePort,
  agentName: string,
  cronName: string,
  update: CronConfigUpdate,
): Promise<CronTaskState | undefined> {
  const existing = await getStoredCronTask(store, agentName, cronName);
  if (!existing) return undefined;
  localCronScheduler.assertSchedulable(applyUpdateForValidation(existing.config, update));
  await store.update(agentName, cronName, update);
  return getStoredCronTask(store, agentName, cronName);
}

export async function deleteStoredCronTask(
  store: CronStorePort,
  agentName: string,
  cronName: string,
): Promise<boolean> {
  const existing = await store.get(agentName, cronName);
  if (!existing) return false;
  await store.delete(agentName, cronName);
  return true;
}

function cronLoadResultToState(entry: CronLoadResult): CronTaskState {
  return {
    agentName: entry.agentName,
    cronName: entry.cronName,
    config: entry.config,
    ...(entry.cronId ? { cronId: entry.cronId } : {}),
    enabled: !entry.config.disabled,
    lastRun: null,
    lastResult: null,
    lastError: null,
    nextRun: null,
    status: 'idle',
  };
}

function applyUpdateForValidation(config: CronConfig, update: CronConfigUpdate): CronConfig {
  return {
    ...config,
    ...(update.disabled !== undefined ? { disabled: update.disabled } : {}),
    ...(update.schedule !== undefined ? { schedule: update.schedule } : {}),
    ...(update.prompt !== undefined ? { prompt: update.prompt } : {}),
    ...(update.session !== undefined ? { session: update.session } : {}),
    ...nullableCronField('timezone', update.timezone),
    ...nullableCronField('activeHours', update.activeHours),
    ...nullableCronField('delivery', update.delivery),
    ...nullableCronField('report_to_root', update.report_to_root),
    ...nullableCronField('report_to_main', update.report_to_main),
  };
}

function nullableCronField<K extends string, T>(
  key: K,
  value: T | null | undefined,
): Partial<Record<K, T | undefined>> {
  if (value === undefined) return {};
  return { [key]: value ?? undefined } as Partial<Record<K, T | undefined>>;
}

function readPositiveInt(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

export {
  type LocalCronRuntime,
  type LocalCronRuntimeOptions,
  createLocalCronRuntime,
} from './execution/runtime.js';
