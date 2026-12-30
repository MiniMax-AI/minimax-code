/**
 * The runtime-written text around a Bunny task, found in one recorded request so the panel can
 * offer each piece as a patch anchor. The headings matched here are the fixed strings of
 * coordinator-text/task-session.ts (first message, execution reminder) and
 * assignment/review-target.ts (review target, verdict contract); the bunny-variant tests render
 * those functions and fail when a heading changes. Data inside them is escaped
 * (`escapeAssignmentData`), so it never contains a closing tag of its own.
 */
import type { WrapperSegment, WrapperSegmentKind } from './contracts.js';
import { countOccurrences, forEachString } from './request-edit.js';

interface Span {
  readonly kind: WrapperSegmentKind;
  readonly start: number;
  readonly end: number;
}

const REMINDER_OPENS = [
  '<system-reminder>\n这是 Bunny 安排的任务。',
  '<system-reminder>\nThis is a task assigned by Bunny.',
] as const;
const REMINDER_CLOSE = '</system-reminder>';
const REVIEW_OPEN = '<review-target>';
const REVIEW_CLOSE = '</review-target>';
const VERDICT_CONTRACTS = [
  {
    open: '核对结论的输出格式（这一轮的结案依据，必须遵守）：',
    close: '不要把没看过的写成看过。',
  },
  {
    open: 'Verification verdict output format (authoritative basis for closing this round; must be followed):',
    close: 'do not claim to have inspected anything you did not actually inspect.',
  },
] as const;

/** `[open, close)` ranges of every `open…close` block, close included. */
function blocks(text: string, open: string, close: string): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf(open, from);
    if (start < 0) return found;
    const closeAt = text.indexOf(close, start + open.length);
    if (closeAt < 0) return found;
    found.push([start, closeAt + close.length]);
    from = closeAt + close.length;
  }
}

interface Bounds {
  readonly range: readonly [number, number];
  readonly stops: readonly string[];
}

/** From any of `headings` (inside `[from, to)`) up to the first of `stops` after it, or `to`. */
function section(
  text: string,
  kind: WrapperSegmentKind,
  headings: readonly string[],
  { range, stops }: Bounds,
): Span | undefined {
  for (const heading of headings) {
    const start = text.indexOf(heading, range[0]);
    if (start < 0 || start >= range[1]) continue;
    const ends = stops
      .map((stop) => text.indexOf(stop, start + heading.length))
      .filter((index) => index >= 0 && index <= range[1]);
    return { kind, start, end: ends.length ? Math.min(...ends) : range[1] };
  }
  return undefined;
}

/** A heading followed by its `prefix` lines, as the first message writes a list. */
function listAfter(
  text: string,
  kind: WrapperSegmentKind,
  pattern: RegExp,
  excluded: ReadonlyArray<readonly [number, number]>,
): Span[] {
  return [...text.matchAll(pattern)]
    .map((match) => ({ kind, start: match.index, end: match.index + match[0].trimEnd().length }))
    .filter((span) => !excluded.some(([from, to]) => span.start >= from && span.start < to));
}

function reminderSpans(text: string, range: readonly [number, number]): Span[] {
  const inner: Array<Span | undefined> = [
    section(
      text,
      'execution-brief',
      ['事项简报（context.md 摘录）：', 'Item brief (context.md excerpt):'],
      {
        range,
        stops: [
          '\n\n用户的现行约束',
          "\n\nUser's active constraints",
          '\n事项目录：',
          '\nItem directory: ',
          '\n\n本任务的目标和用户的原话',
          "\n\nThis task's goal and the user's exact words",
        ],
      },
    ),
    section(
      text,
      'execution-constraints',
      [
        '用户的现行约束（Bunny 的近期约定）：',
        "User's active constraints (Bunny's recent agreements):",
      ],
      {
        range,
        stops: [
          '\n事项目录：',
          '\nItem directory: ',
          '\n\n本任务的目标和用户的原话',
          "\n\nThis task's goal and the user's exact words",
        ],
      },
    ),
    section(
      text,
      'execution-criteria',
      [
        '完成标准（以此为准，逐条核对）：',
        'Completion criteria (authoritative, check item by item):',
      ],
      {
        range,
        stops: ['\n\n执行约定：', '\n\nExecution conventions:'],
      },
    ),
    section(text, 'execution-conventions', ['执行约定：', 'Execution conventions:'], {
      range,
      stops: [`\n${REMINDER_CLOSE}`],
    }),
  ];
  return [
    { kind: 'execution-reminder', start: range[0], end: range[1] },
    ...inner.filter((span): span is Span => span !== undefined),
  ];
}

/** The file headings of a review target: the single list, or the lists grouped by role. */
const REVIEW_FILE_HEADINGS = [
  '交付的文件：',
  '交付物：',
  '证据：',
  '未标角色：',
  'Delivered files:',
  'Deliverables:',
  'Evidence:',
  'Unlabelled role:',
];

/** The first file heading inside the block, whichever form the block was written in. */
function firstFileHeading(text: string, range: readonly [number, number]): string | undefined {
  return REVIEW_FILE_HEADINGS.map((heading) => ({
    heading,
    at: text.indexOf(`\n${heading}`, range[0]),
  }))
    .filter(({ at }) => at >= 0 && at < range[1])
    .sort((a, b) => a.at - b.at)[0]?.heading;
}

function reviewSpans(text: string, range: readonly [number, number]): Span[] {
  const labels = [
    '\n完成标准：',
    '\nCompletion criteria:',
    '\n最终回复：',
    '\nFinal reply:',
    ...REVIEW_FILE_HEADINGS.map((heading) => `\n${heading}`),
    '\n用户引用与选区',
    '\nUser references and selections',
    `\n${REVIEW_CLOSE}`,
  ];
  const files = firstFileHeading(text, range);
  const inner: Array<Span | undefined> = [
    section(text, 'review-goal', ['目标：', 'Goal: '], { range, stops: ['\n'] }),
    section(text, 'review-criteria', ['完成标准：', 'Completion criteria:'], {
      range,
      stops: labels,
    }),
    section(text, 'review-final-reply', ['最终回复：', 'Final reply:'], { range, stops: labels }),
    // The grouped lists form one span: they are one piece of the block, as the single list was.
    files
      ? section(text, 'review-files', [files], {
          range,
          stops: ['\n用户引用与选区', '\nUser references and selections', `\n${REVIEW_CLOSE}`],
        })
      : undefined,
  ];
  return [
    { kind: 'review-target', start: range[0], end: range[1] },
    ...inner.filter((span): span is Span => span !== undefined),
  ];
}

/**
 * The wrapper spans of one request string.
 * @internal Exported only for focused tests.
 */
export function stringSpans(text: string): Span[] {
  const reminders = REMINDER_OPENS.flatMap((open) => blocks(text, open, REMINDER_CLOSE)).sort(
    (a, b) => a[0] - b[0],
  );
  const reviews = blocks(text, REVIEW_OPEN, REVIEW_CLOSE);
  const contracts = VERDICT_CONTRACTS.flatMap(({ open, close }) => blocks(text, open, close)).sort(
    (a, b) => a[0] - b[0],
  );
  const fenced = [...reminders, ...reviews];
  return [
    ...listAfter(
      text,
      'task-criteria',
      /(?:完成标准：|Completion criteria:)\n(?:- [^\n]*(?:\n|$))+/gu,
      fenced,
    ),
    ...listAfter(
      text,
      'task-user-words',
      /(?:用户原话：|User's words:)\n(?:>[^\n]*(?:\n|$))+/gu,
      fenced,
    ),
    ...reminders.flatMap((range) => reminderSpans(text, range)),
    ...reviews.flatMap((range) => reviewSpans(text, range)),
    ...contracts.map(([start, end]): Span => ({ kind: 'review-verdict-contract', start, end })),
  ];
}

/** Every wrapper segment of `body`, first occurrence of each text, in document order. */
export function findWrapperSegments(body: unknown): WrapperSegment[] {
  const segments: WrapperSegment[] = [];
  const seen = new Set<string>();
  forEachString(body, (text, pointer) => {
    for (const span of stringSpans(text)) {
      const value = text.slice(span.start, span.end);
      const key = `${span.kind}\u0000${value}`;
      if (!value || seen.has(key)) continue;
      seen.add(key);
      segments.push({
        kind: span.kind,
        text: value,
        pointer,
        start: span.start,
        end: span.end,
        occurrences: countOccurrences(body, value),
      });
    }
  });
  return segments;
}

/** The segment for a located Bunny system prompt, so the main conversation lists one too. */
export function textSegment(
  body: unknown,
  kind: WrapperSegmentKind,
  value: string,
): WrapperSegment | undefined {
  let found: WrapperSegment | undefined;
  forEachString(body, (text, pointer) => {
    const start = found ? -1 : text.indexOf(value);
    if (start < 0) return;
    found = {
      kind,
      text: value,
      pointer,
      start,
      end: start + value.length,
      occurrences: countOccurrences(body, value),
    };
  });
  return found;
}
