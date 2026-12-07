/**
 * What AgentHost's orchestration core uses of the shared skill catalog window
 * lifecycle. Core may not import `@mavis/agent-tools`; this concrete adapter is
 * its one entry to it.
 */
export {
  createSkillCatalogContextHook,
  createSkillCatalogResponseHook,
  disposeSkillCatalogSession,
  endSkillCatalogWindow,
  forgetSkillCatalogAnnouncements,
} from '@mavis/agent-tools/skill-catalog-window';
