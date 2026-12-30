import { BunnyTaskModelInvalidError, type BunnyOptions } from '../../service/bunny/index.js';
import type { SessionRecord, SessionSystemOwner } from '../../service/session-system/index.js';
import type { LocalRuntimeConfig } from '../../service/model-system/index.js';
import type { GlobalEventPublisher } from '../events.js';
import { publishModelUpdated } from './lifecycle-application.js';
import {
  bunnyPresetViews,
  bunnyPresetFields,
  resolveBunnyMainAssistantModel,
  sessionMatchesBunnyPreset,
  modelSnapshot,
  type BunnyRemoteModelDefaults,
} from './bunny-model-defaults.js';

export function createBunnyModelPlans(options: {
  config(): LocalRuntimeConfig | undefined;
  policy(): BunnyRemoteModelDefaults | undefined;
  activeRoot(): Promise<SessionRecord | undefined>;
  records: Pick<SessionSystemOwner['sessions']['records'], 'requireSession' | 'mutateSession'>;
  validate: BunnyOptions['validateTaskModel'];
  publish: GlobalEventPublisher;
}): NonNullable<BunnyOptions['modelPlans']> {
  return {
    activeTask: async () => {
      const task = (await options.activeRoot())?.bunnyModelPlan?.task;
      return task === undefined ? undefined : { task };
    },
    changeTask: async (model, savePreference) => {
      const root = await options.activeRoot();
      if (!root?.bunnyModelPlan) {
        await savePreference();
        // The settings panel reloads both models on the main session's update.
        if (root) publishModelUpdated(options.publish, root);
        return;
      }
      const updated = await options.records.mutateSession(
        root.sessionId,
        { bunnyModelPlan: { task: model ?? null } },
        modelSnapshot(root),
      );
      publishModelUpdated(options.publish, updated);
    },
    view: async (sessionId) => {
      const config = options.config();
      const policy = options.policy();
      const modelPresets = bunnyPresetViews(config, policy);
      const root = await options.records.requireSession(sessionId);
      const plan = root.bunnyModelPlan;
      const preset = modelPresets.find((p) => p.id === plan?.id);
      const fields = config && preset?.available && bunnyPresetFields(config, preset);
      const matches = fields && sessionMatchesBunnyPreset(root, fields);
      const assistantModel = resolveBunnyMainAssistantModel(root, config, policy);
      return {
        modelPresets,
        modelPresetId: matches ? preset?.id : undefined,
        ...(assistantModel ? { assistantModel } : {}),
      };
    },
    apply: async (sessionId, id) => {
      const root = await options.records.requireSession(sessionId);
      if (!id) {
        await options.records.mutateSession(
          sessionId,
          { bunnyModelPlan: { task: root.bunnyModelPlan?.task } },
          modelSnapshot(root),
        );
        return;
      }
      const config = options.config();
      const preset = bunnyPresetViews(config, options.policy()).find((p) => p.id === id);
      if (!config || !preset?.available)
        throw new BunnyTaskModelInvalidError('Model preset is unavailable');
      const check = options.validate;
      try {
        await Promise.all([check?.(preset.coordinator), check?.(preset.task)]);
      } catch (error) {
        throw new BunnyTaskModelInvalidError(
          error instanceof Error ? error.message : String(error),
        );
      }
      const updated = await options.records.mutateSession(
        sessionId,
        bunnyPresetFields(config, preset),
        modelSnapshot(root),
      );
      publishModelUpdated(options.publish, updated);
    },
  };
}
