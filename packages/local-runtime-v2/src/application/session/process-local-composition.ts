import type { V1ServiceCompatibility } from '../../compat/v1/runtime.js';
import { createProcessLocalApplication } from '../index.js';
import { createProcessLocalMiniAppApplication } from './process-local-miniapp-application.js';

type ProcessLocalApplicationOptions = Parameters<typeof createProcessLocalApplication>[0];
type ProcessLocalMiniAppArgs = Parameters<typeof createProcessLocalMiniAppApplication>;

/**
 * Wires the process-local Application facade over owners the runtime has already
 * initialized, keeping that wiring out of the services composition root.
 */
export function composeProcessLocalApplication(input: {
  readonly eventBus: ProcessLocalApplicationOptions['eventBus'];
  readonly usageCommits: ProcessLocalApplicationOptions['usageCommits'];
  readonly compatibility: Pick<V1ServiceCompatibility, 'skills' | 'peripherals'>;
  readonly listRuntimeSkills: ProcessLocalApplicationOptions['skills']['listRuntimeSkills'];
  readonly getSkill: ProcessLocalApplicationOptions['skills']['getSkill'];
  readonly setSkillEnabled: ProcessLocalApplicationOptions['skills']['setSkillEnabled'];
  readonly plugins: ProcessLocalApplicationOptions['plugins'];
  readonly pluginControl: ProcessLocalMiniAppArgs[0];
  readonly miniApp: ProcessLocalMiniAppArgs[1];
  readonly planEntryEnabled: () => boolean;
  readonly sessionReports?: ProcessLocalApplicationOptions['sessionReports'];
  readonly instructions?: ProcessLocalApplicationOptions['instructions'];
  readonly mcp: ProcessLocalApplicationOptions['peripherals']['mcp'];
  readonly mcpAuth?: ReturnType<typeof createProcessLocalApplication>['mcpAuth'];
  readonly pluginHookSessions?: ReturnType<
    typeof createProcessLocalApplication
  >['pluginHookSessions'];
  readonly modelProvider: ProcessLocalApplicationOptions['modelProvider'];
}): ReturnType<typeof createProcessLocalApplication> {
  const application = createProcessLocalApplication({
    eventBus: input.eventBus,
    usageCommits: input.usageCommits,
    skills: {
      listSkills: (request) => input.compatibility.skills.listSkills(request),
      listRuntimeSkills: (request) => input.listRuntimeSkills(request),
      getSkill: (request, options) => input.getSkill(request, options),
      setSkillEnabled: (request, enabled) => input.setSkillEnabled(request, enabled),
    },
    plugins: input.plugins,
    miniApps: createProcessLocalMiniAppApplication(input.pluginControl, input.miniApp),
    workspace: { ...input.compatibility.peripherals.workspace },
    plan: { isEntryEnabled: input.planEntryEnabled },
    ...(input.sessionReports ? { sessionReports: input.sessionReports } : {}),
    instructions: input.instructions,
    peripherals: { ...input.compatibility.peripherals, mcp: input.mcp },
    modelProvider: input.modelProvider,
  });
  return {
    ...application,
    ...(input.mcpAuth ? { mcpAuth: input.mcpAuth } : {}),
    ...(input.pluginHookSessions ? { pluginHookSessions: input.pluginHookSessions } : {}),
  };
}
