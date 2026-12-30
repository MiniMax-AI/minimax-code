export type {
  AvailableMiniAppDefinition,
  InitializedPluginService,
  InstalledExtensionEntry,
  InstalledExtensionSource,
  MiniAppPluginControl,
  PluginServiceDependencies,
  PluginServiceLogger,
} from './contracts.js';
export type { AcceptedMiniApp, MiniAppDefinition } from './plugin/runtime/miniapp/candidate.js';
export type { PluginMcpCallSource, PluginMcpCallTarget } from './mcp/plugin-mcp-call-source.js';
export { initializePluginService } from './initialize.js';
export { normalizedPluginName, settleInBackground } from './plugin-system-helpers.js';
export { SkillEnabledState } from './skill/enabled-state.js';
export { PluginSystemCloudTransport, PluginSystemCloudTransportError } from './cloud-transport.js';
// Same deterministic-ZIP and sha256-tree-v1 contract, reused by official model access delivery.
export { materializeOfficialPluginArchive } from './plugin/package/archive-cache.js';
export { laterHostVersion } from './plugin/package/miniapp/engines.js';
export { PluginSystemError } from './errors.js';
export { PluginDesktopFacadeError } from './plugin/runtime/desktop-facade.js';
export { createPluginNameReservations, resolvePluginCloudBaseUrl } from './initialize.js';
export { initializePluginHookPermissions } from './hook-permissions/initialize.js';
// computePluginDirectoryDigest is the sha256-tree-v1 contract model access delivery also reuses.
export {
  collectPluginPackageFiles,
  computePluginContentDigest,
  computePluginDirectoryDigest,
  materializeContentAddressedDirectory,
  PLUGIN_PACKAGE_V1_LIMITS,
  PluginPackageContractError,
  type PluginContractEntry,
} from './plugin/package/package-contract.js';
export { writePackageEntries } from './plugin/package/archive-cache.js';
export {
  readImportedPluginPackage,
  scanLocalPluginPackages,
} from './plugin/package/package-readers.js';
export { PluginReaderError } from './plugin/package/reader-errors.js';
export type { PluginHarness } from './plugin/package/types.js';
export type { ReadPluginPackage } from './plugin/package/types.js';
export { declaredMiniAppPermissions } from './plugin/package/miniapp/permissions.js';
export { parseSkillFrontmatter } from './skill/frontmatter.js';
export type { PluginWorkSharePort } from './contracts.js';
export type { InstalledLocalPlugin } from './plugin/local/local-plugin-install.js';
export { isMiniMaxPluginName } from './plugin/package/minimax-reader.js';
export { readExtensionCandidatePackage } from './plugin/package/package-readers.js';
export type { ExtensionCandidatePackage } from './plugin/package/types.js';
export { parseAppReference } from './app/reader.js';
