import type { LocalTaskAdapter } from '@mavis/agent-tools/desktop';
import { startBackgroundLocalTask } from '../background-bash/index.js';
import type { LocalSessionRecord } from '../../infra/conversation/session-record.js';
import type { LocalTaskRunnerHostWithSessionLookup } from '../background-bash/index.js';
import { runForegroundLocalTask } from './execution/local-task-runner.js';

export function buildLocalTaskAdapter(
  host: LocalTaskRunnerHostWithSessionLookup,
  parentSession: LocalSessionRecord,
): LocalTaskAdapter {
  return {
    runForeground: (toolCtx, taskInput, signal, onChildStarted) =>
      runForegroundLocalTask({
        host,
        parentSession,
        toolCtx,
        taskInput,
        signal,
        ...(onChildStarted ? { onChildStarted } : {}),
      }),
    startBackground: (toolCtx, taskInput, signal) =>
      startBackgroundLocalTask({ host, parentSession, toolCtx, taskInput, signal }),
  };
}
