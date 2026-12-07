import type { BunnyFirstUse } from '../../../infra/db/bunny-store.js';

/**
 * Bunny's onboarding reminders live in one file, assets/agents/bunny/onboarding.md.
 * Each section is a tag on its own line, such as `<first_message>` and `</first_message>`.
 * A tag inside a sentence, such as "follow <closing_offer>", is a reference, not a section.
 */
const SECTIONS = [
  'first_message',
  'first_dispatch',
  'first_item',
  'first_report',
  'card_review',
  'card_brief',
  'card_create',
  'closing_offer',
] as const;
export type OnboardingSection = (typeof SECTIONS)[number];

/**
 * The sections for the user's first message to Bunny. The starter cards
 * disappear after that message, so a request a card filled in can only be the
 * first message, and Bunny picks the card section that matches it.
 */
export const FIRST_MESSAGE_SECTIONS: readonly OnboardingSection[] = [
  'first_message',
  'card_review',
  'card_brief',
  'card_create',
  'closing_offer',
];

/** A brief or a game comes back with the first report, so the closing offer comes with it. */
const FIRST_USE_SECTIONS: Record<BunnyFirstUse, readonly OnboardingSection[]> = {
  dispatch: ['first_dispatch'],
  space: ['first_item'],
  report: ['first_report', 'closing_offer'],
};

/** The sections injected on a delta task_report Turn while the first report is still pending. */
export const FIRST_REPORT_SECTIONS: readonly OnboardingSection[] = FIRST_USE_SECTIONS.report;

/** The sections for the first uses that have not happened yet. */
export function firstUseSections(pending: readonly BunnyFirstUse[]): OnboardingSection[] {
  return pending.flatMap((item) => FIRST_USE_SECTIONS[item]);
}

/**
 * One `<onboarding>` reminder: the overview, then each requested section once,
 * in file order. Empty when nothing is requested. Throws when the file lacks a
 * section, so the Turn goes on without the reminder and it is owed.
 */
export function renderOnboarding(source: string, sections: readonly OnboardingSection[]): string {
  if (sections.length === 0) return '';
  const normalized = source.replace(/\r\n?/g, '\n');
  const wanted = new Set(sections);
  const parts = [
    section(normalized, 'overview'),
    ...SECTIONS.filter((name) => wanted.has(name)).map((name) => section(normalized, name)),
  ];
  return `<onboarding>\n${parts.join('\n\n')}\n</onboarding>`;
}

function section(source: string, name: string): string {
  const match = new RegExp(`^<${name}>\\n[\\s\\S]*?\\n</${name}>$`, 'm').exec(source);
  if (!match) throw new Error(`onboarding.md has no <${name}> section`);
  return match[0];
}
