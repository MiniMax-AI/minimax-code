import { SESSION_TITLE_MAX_UNICODE_LENGTH } from '@mavis/conversation-contract';

export const TASK_TITLE_GUIDANCE =
  "Short child Session title shown to the user. Write it in the user's language. " +
  `Hard limit: ${SESSION_TITLE_MAX_UNICODE_LENGTH} Unicode characters including spaces and punctuation. ` +
  'Start with a natural, unabbreviated action verb and name the specific object. ' +
  'For a target named by the user (e.g. a function, component or file), use "<verb> <exact identifier>". ' +
  'The identifier is required even for long names. Drop optional details first. ' +
  'Only if the verb and identifier alone exceed the hard limit, use a brief description instead and keep the full name in `prompt`. ' +
  'Prefer 审查 SearchResultList 的 key 改动 over 审查 key 改动回归风险. ' +
  'For tasks without an identifier, aim for 6–16 characters in Chinese or 3–5 words in English, e.g. 审查购物车满减规则 over 审购物车满减规则. ' +
  'Omit the Agent name and put execution details in `prompt`.';
