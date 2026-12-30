import type { PluginMarketplaceDetail } from '@mavis/protocol/local';

import { normalizedPluginName } from '../../../plugin-system-helpers.js';
import type { PluginSystem } from '../../../plugin-system.js';
import { postInstallWire } from './package-views.js';

type OfficialPostInstall = PluginMarketplaceDetail['postInstall'];

/**
 * `postInstall` comes from the installed package manifest, so only a package already on this
 * device declares it. It is a convenience: a read failure never fails the caller.
 */
export async function installedOfficialPostInstall(
  system: Pick<PluginSystem, 'listOfficialPluginStates'>,
  pluginName: string,
): Promise<OfficialPostInstall> {
  try {
    const key = normalizedPluginName(pluginName);
    const states = await system.listOfficialPluginStates();
    const plugin = states.find(
      (state) =>
        state.installation.installed && normalizedPluginName(state.installation.name) === key,
    )?.plugin;
    return plugin?.postInstall ? postInstallWire(plugin.postInstall) : undefined;
  } catch {
    return undefined;
  }
}

/** Only a completed install answers the user's click, so only it carries the action. */
export async function withInstallPostInstall<T extends { installExists: boolean }>(
  system: Pick<PluginSystem, 'listOfficialPluginStates'>,
  action: string,
  pluginName: string,
  response: T,
): Promise<T & { postInstall?: OfficialPostInstall }> {
  if (action !== 'install' || !response.installExists) return response;
  const postInstall = await installedOfficialPostInstall(system, pluginName);
  return postInstall ? { ...response, postInstall } : response;
}
