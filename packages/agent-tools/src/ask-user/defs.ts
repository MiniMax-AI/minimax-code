import { Type, type Static } from '@sinclair/typebox';

import type { ToolDefinition } from '@mavis/agent-core/tools';

import { prepareAskUserArguments } from './prepare-ask-user-arguments.js';

const LocalAskUserImageSchema = Type.Object({
  src: Type.String({
    description: 'HTTPS URL or local /mavis/api/... path for an image shown in the question UI.',
  }),
  alt: Type.Optional(Type.String({ description: 'Accessible alt text for the image.' })),
  caption: Type.Optional(Type.String({ description: 'Optional image caption.' })),
});

const LocalAskUserOptionSchema = Type.Object({
  id: Type.Optional(Type.String({ description: 'Stable id; generated if omitted.' })),
  label: Type.String({
    description: 'Self-contained action and outcome. No recommendation suffix; use recommended.',
  }),
  description: Type.Optional(Type.String({ description: 'Optional tradeoff; may be hidden.' })),
  image: Type.Optional(LocalAskUserImageSchema),
  recommended: Type.Optional(
    Type.Boolean({
      description:
        'Mark at most one safe default. Goal mode may auto-select this or the first option after 60 seconds; never assume approval.',
    }),
  ),
});

/**
 * The question and option rules are stated here and repeated for every managed
 * model, `MiniMax-M4` included, in `<ask-user-guidance>`
 * (ask-user-reminders.ts), so this wording must not contradict it.
 */
const LocalAskUserStepSchema = Type.Object({
  id: Type.Optional(Type.String({ description: 'Stable id; generated if omitted.' })),
  header: Type.Optional(Type.String({ description: 'Short section label.' })),
  question: Type.String({
    description:
      'One directly answerable plain-text question. Include essential context and ask for the missing input itself.',
  }),
  description: Type.Optional(Type.String({ description: 'Optional context; may be hidden.' })),
  image: Type.Optional(LocalAskUserImageSchema),
  options: Type.Array(LocalAskUserOptionSchema, {
    minItems: 2,
    maxItems: 4,
    description:
      '2–4 peer choices, explicit outcomes, safe default first. Single choices must be exclusive. Never add Other; the UI accepts free text.',
  }),
  selectionMode: Type.Optional(
    Type.Union([Type.Literal('single'), Type.Literal('multiple')], {
      description: 'Default single. Use multiple only for meaningful combinations.',
    }),
  ),
});

type LocalAskUserPreparedArguments = {
  mode?: 'questionnaire';
  browserHandoffId?: string;
  async?: boolean;
  title?: string;
  steps: Static<typeof LocalAskUserStepSchema>[];
};

/**
 * Why `async` stays optional in the schema: prompt rules are recommendations,
 * and a required field would turn every call that forgets it into a schema
 * validation failure.
 *
 * The language rule is stated once here instead of in every text field: the
 * questionnaire is read by the local user, so title, questions, labels and
 * descriptions follow the conversation language, or `appLocale` when none is
 * established yet.
 */
export const LocalAskUserToolDef = {
  name: 'ask_user',
  executionMode: 'sequential',
  prepareArguments: prepareAskUserArguments,
  description: [
    "Ask the local desktop user structured questions (write title, questions, labels, and descriptions in the user's language—matching the conversation language, or `appLocale` from Environment when none is established, never inferred from filenames).",
    '- Ask before building on a guess when the decision determines direction, one of mutually exclusive versions, user-only facts, or scope/permissions. Resolve discoverable facts with tools first; never ask in plain prose without calling this tool.',
    '- When `show_widget` is available, do not ask about display format or switchable parameters: pick reasonable defaults and expose switches in the card.',
    '- Set `async` on every call: `false` to wait when your next step depends on the answer; `true` to return immediately and continue independent work.',
    '- Respect requests not to clarify unless confirmation is required. Do not duplicate a dedicated action card. Group related decisions. Follow the returned mode; do not assume or repeat pending answers.',
    '- For final approval ask one single-choice question naming the exact action, target, scope and consequences. Offer only confirm or leave unchanged; recommend the latter.',
  ].join('\n'),
  schema: Type.Object(
    {
      mode: Type.Optional(Type.Literal('questionnaire')),
      browserHandoffId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 64,
          description:
            'For a user-only step on a visible Desktop Browser page, copy the ID returned by release_tab. Ask one question with single-choice options done and cancel. Keep async false.',
        }),
      ),
      async: Type.Optional(
        Type.Boolean({
          description: 'Wait if blocked; otherwise keep working independently.',
        }),
      ),
      title: Type.Optional(Type.String({ description: 'Optional plain-text title.' })),
      steps: Type.Array(LocalAskUserStepSchema, {
        minItems: 1,
        maxItems: 4,
        description: 'Ask only necessary, separate decisions.',
      }),
    },
    { additionalProperties: false },
  ),
} as const satisfies ToolDefinition;
export type LocalAskUserToolInput = Static<typeof LocalAskUserToolDef.schema>;

export const LocalFeatureEnableToolDef = {
  name: 'request_feature_enable',
  loading: 'on_demand',
  executionMode: 'sequential',
  description:
    'Request a product-owned feature enable card and pause this turn until the local desktop user responds. Call this tool only when a trusted system reminder explicitly requests it. Pass the feature key from that reminder verbatim; never invent a feature key. This tool requests user consent and does not enable the feature directly.',
  schema: Type.Object(
    {
      featureKey: Type.String({
        minLength: 1,
        description: 'Product feature key supplied verbatim by a trusted system reminder.',
      }),
    },
    { additionalProperties: false },
  ),
} as const satisfies ToolDefinition;
export type LocalFeatureEnableToolInput = Static<typeof LocalFeatureEnableToolDef.schema>;
