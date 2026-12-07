import type { ContextUsagePromptRange } from '../contracts.js';
import type {
  ComposedPrompt,
  SystemPromptFacts,
  SystemPromptLayerSwitches,
  SystemPromptSection,
} from './contracts.js';
import { environmentContextBlock } from './environment-block.js';
import { composeMemoryBlocks } from './memory-blocks.js';
import { addRuntimeRules, type IdentityWithRules } from './runtime-rules.js';

interface PromptPart {
  readonly text: string;
  readonly kind?: ContextUsagePromptRange['kind'];
  readonly ranges?: readonly ContextUsagePromptRange[];
  /** The preview section this part belongs to; adjacent parts of one kind merge. */
  readonly section?: SystemPromptSection['kind'];
  readonly sections?: readonly SystemPromptSection[];
}

/** A composed prompt with the region each layer occupies, for previews. */
export interface SectionedSystemPrompt extends ComposedPrompt {
  readonly sections: readonly SystemPromptSection[];
}

type KeptLayers = { readonly [K in keyof Required<SystemPromptLayerSwitches>]: boolean };

/**
 * Composes the system prompt in layer order: identity (with runtime rules),
 * appended override, instructions, environment, Session Context for
 * non-interactive surfaces, memory, the Skills catalog, the subagent catalog and
 * the coordinator memory. A raw override is the whole prompt instead.
 */
export function composeSystemPrompt(facts: SystemPromptFacts): ComposedPrompt {
  const { text, ranges } = composeSystemPromptSections(facts);
  return { text, ranges };
}

/** `composeSystemPrompt` plus the region of each layer in the text. */
export function composeSystemPromptSections(facts: SystemPromptFacts): SectionedSystemPrompt {
  const raw = rawSystemPrompt(facts);
  if (raw !== undefined) return composePromptParts([{ text: raw, section: 'raw' }]);
  const { interactiveSurface } = facts;
  const keep = keptLayers(facts);
  return composePromptParts([
    composeIdentityPrompt(facts, keep),
    {
      text: keep.environment ? environmentContextBlock(facts.environment) : '',
      section: 'environment',
    },
    ...(!interactiveSurface
      ? [
          { text: '# Session Context', section: 'session' as const },
          { text: facts.surfacePrompt?.trim() ?? '', section: 'session' as const },
          { text: facts.sessionPrompt.trim(), section: 'session' as const },
        ]
      : []),
    ...(keep.memory && facts.memory ? composeMemoryBlocks(facts.memory) : []).map((text) => ({
      text,
      kind: 'MEMORY' as const,
      section: 'memory' as const,
    })),
    { text: keep.skills ? facts.skillsCatalog.trim() : '', kind: 'SKILLS', section: 'skills' },
    { text: facts.subagentCatalog?.trim() ?? '', section: 'subagents' },
    { text: facts.coordinatorMemory?.trim() ?? '', kind: 'MEMORY', section: 'memory' },
  ]);
}

/** A raw override reaches the same surfaces as the other overrides. */
function rawSystemPrompt(facts: SystemPromptFacts): string | undefined {
  if (!facts.interactiveSurface || facts.coordinatorIdentity) return undefined;
  return facts.overrides?.rawSystemPrompt?.trim();
}

/**
 * Layer switches reach the same surfaces as the identity overrides: interactive
 * main Agents, never a task child or a coordinator that owns its whole prompt.
 */
function keptLayers(facts: SystemPromptFacts): KeptLayers {
  const switches =
    facts.interactiveSurface && !facts.coordinatorIdentity ? facts.overrides?.layers : undefined;
  return {
    runtimeRules: switches?.runtimeRules !== false,
    instructions: switches?.instructions !== false,
    environment: switches?.environment !== false,
    memory: switches?.memory !== false,
    skills: switches?.skills !== false,
  };
}

function composeIdentityPrompt(facts: SystemPromptFacts, keep: KeptLayers): SectionedSystemPrompt {
  if (facts.coordinatorIdentity) {
    return composePromptParts([
      { text: facts.corePrompt.trim(), section: 'identity' },
      { text: facts.globalInstructions.trim(), kind: 'OTHER', section: 'instructions' },
    ]);
  }
  const overrides = facts.interactiveSurface ? facts.overrides : undefined;
  const customPrompt = overrides?.customPrompt?.trim();
  const appendPrompt = overrides?.appendSystemPrompt?.trim() ?? '';
  const globalInstructions = keep.instructions ? facts.globalInstructions.trim() : '';
  const projectInstructions = keep.instructions ? facts.projectInstructions.trim() : '';
  const rulesScope = {
    interactiveSurface: facts.interactiveSurface,
    rootSessionPrompt: [facts.surfacePrompt, facts.sessionPrompt].filter(Boolean).join('\n\n'),
    ...(keep.runtimeRules ? { rules: facts.runtimeRules } : {}),
  };
  const identity: readonly PromptPart[] = customPrompt
    ? [identityWithRulesPart(addRuntimeRules(customPrompt, rulesScope))]
    : [
        { text: facts.persona?.trim() ?? '', section: 'identity' },
        identityWithRulesPart(addRuntimeRules(facts.corePrompt.trim(), rulesScope)),
        { text: facts.basePrompt.trim(), section: 'identity' },
      ];
  return composePromptParts([
    ...identity,
    { text: appendPrompt, section: 'append' },
    {
      text: instructionsPreamble(facts, globalInstructions || projectInstructions),
      section: 'instructions',
    },
    { text: globalInstructions, kind: 'OTHER', section: 'instructions' },
    { text: projectInstructions, kind: 'OTHER', section: 'instructions' },
  ]);
}

/**
 * The identity text as its own regions around the runtime rules placed inside
 * it. Blank space between two rules joins them into one region.
 */
function identityWithRulesPart({ text, rules }: IdentityWithRules): PromptPart {
  const sections: SystemPromptSection[] = [];
  let cursor = 0;
  for (const rule of rules) {
    sections.push(...identityRegion(text, cursor, rule.startOffset));
    sections.push({ kind: 'runtime_rules', ...rule });
    cursor = rule.endOffset;
  }
  sections.push(...identityRegion(text, cursor, text.length));
  return { text, sections: sections.reduce(mergeSection, []) };
}

/** The identity text between two offsets without its surrounding blank space; none when blank. */
function identityRegion(text: string, start: number, end: number): readonly SystemPromptSection[] {
  const region = text.slice(start, end);
  const content = region.trim();
  if (!content) return [];
  const startOffset = start + region.indexOf(content);
  return [{ kind: 'identity', startOffset, endOffset: startOffset + content.length }];
}

/**
 * The preamble only renders when at least one instruction layer is present, so
 * an empty workspace never claims that context follows.
 */
function instructionsPreamble(facts: SystemPromptFacts, instructions: string): string {
  return instructions ? (facts.instructionsPreamble?.trim() ?? '') : '';
}

/**
 * Joins non-empty parts with a blank line, or a single newline right after a
 * Markdown heading, and shifts every nested range and section by the part's
 * start offset. Adjacent sections of one kind become one.
 */
function composePromptParts(parts: readonly PromptPart[]): SectionedSystemPrompt {
  return parts
    .filter((part) => part.text)
    .reduce<SectionedSystemPrompt>(
      (composed, part, index, contentParts) => {
        const followsHeading = /^#{1,6} [^\n]+$/u.test(contentParts[index - 1]?.text ?? '');
        const boundary = followsHeading ? '\n' : '\n\n';
        const separator = composed.text ? boundary : '';
        const startOffset = composed.text.length + separator.length;
        const text = `${composed.text}${separator}${part.text}`;
        const ownRange = part.kind
          ? [{ kind: part.kind, startOffset, endOffset: text.length }]
          : [];
        const nestedRanges = (part.ranges ?? []).map((range) => ({
          kind: range.kind,
          startOffset: startOffset + range.startOffset,
          endOffset: startOffset + range.endOffset,
        }));
        const partSections: SystemPromptSection[] = [
          ...(part.section ? [{ kind: part.section, startOffset, endOffset: text.length }] : []),
          ...(part.sections ?? []).map((section) => ({
            kind: section.kind,
            startOffset: startOffset + section.startOffset,
            endOffset: startOffset + section.endOffset,
          })),
        ];
        return {
          text,
          ranges: [...composed.ranges, ...ownRange, ...nestedRanges],
          sections: partSections.reduce(mergeSection, composed.sections),
        };
      },
      { text: '', ranges: [], sections: [] },
    );
}

function mergeSection(
  sections: readonly SystemPromptSection[],
  next: SystemPromptSection,
): readonly SystemPromptSection[] {
  const last = sections.at(-1);
  if (last?.kind !== next.kind) return [...sections, next];
  return [...sections.slice(0, -1), { ...last, endOffset: next.endOffset }];
}
