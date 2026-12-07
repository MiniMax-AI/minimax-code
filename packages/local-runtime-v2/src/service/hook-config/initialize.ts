import type {
  HookConfigManagement,
  HookConfigServiceOptions,
  TurnConfigHookSource,
} from './contracts.js';
import { HookConfigService } from './hook-config.service.js';
import { ProjectHookEnablementRepository } from './project-hook-enablement.repository.js';
import { ConfigHookSource } from './turn-hook-source.js';

export interface InitializedHookConfigService {
  readonly management: HookConfigManagement;
  readonly turnHooks: TurnConfigHookSource;
}

export function initializeHookConfigService(
  options: HookConfigServiceOptions,
): InitializedHookConfigService {
  const enablement = new ProjectHookEnablementRepository(
    options.dataDir,
    options.nowMs ?? Date.now,
    options.logger,
  );
  const source = new ConfigHookSource(options.dataDir, enablement, options.logger);
  return {
    management: new HookConfigService(options, source, enablement),
    turnHooks: source,
  };
}
