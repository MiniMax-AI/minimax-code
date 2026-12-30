import { createHash } from 'node:crypto';

import { Type, type Static } from '@sinclair/typebox';
import { html as htmlSpec, parseFragment } from 'parse5';

import { defineRuntimeTool, type ToolDefinition, type ToolResult } from '@mavis/agent-core/tools';

import { desktopToolFailure } from './desktop-tool-result.js';
import type { LocalRuntimeTool, LocalRuntimeToolContext } from './types.js';

/**
 * 新版 GenUI 的 `show_widget`。只在桌面应用自己的 Runtime 注册（有桌面窗口才渲染得了），
 * SSH 远端、TUI / CLI 都看不到。卡片的渲染、交互、导出在桌面端完成，这里只做参数校验。
 *
 * 触发规则和画法在内置技能 `visualize` 里（技能描述常驻技能目录，正文和参考文件按需读取）。
 * 工具保持默认加载、顶层调用：参数要流式送到卡片，按需加载的工具要经 mcp_invoke 调用，会破坏流式。
 */

export const SHOW_WIDGET_TOOL_NAME = 'show_widget';
/** 已删除的旧工具，历史消息里还有它的调用记录；界面用这个名字把它们隐藏。 */
export const READ_WIDGET_GUIDE_TOOL_NAME = 'read_widget_guide';
export const VISUALIZE_SKILL_NAME = 'visualize';

export const SHOW_WIDGET_LIMITS = {
  htmlBytes: 1024 * 1024,
  titleChars: 120,
} as const;

export const ShowWidgetToolDef = {
  name: SHOW_WIDGET_TOOL_NAME,
  executionMode: 'sequential',
  description:
    'Render an interactive Living UI HTML fragment as a card inline in the conversation (charts, dashboards, diagrams, explainers, simulators, UI mockups).\n\n' +
    '- Honor explicit requests for Living UI (Generative UI / interactive inline cards), a diagram, text only or a file. Read the whole request. If it only asks for a definition ("What is X?", "什么是 X？"), one fact, a translation, copyable text/code or one fixed result, answer directly without visualize or show_widget. Keep safety advice in prose.\n' +
    '- Default to a card for appearance, mechanisms, motion, paths, layouts, processes, geometric reasoning and why something happens, even for short questions. Skip decorative visuals.\n' +
    '- For multi-factor choices, ranges, thresholds, adjustable assumptions, filters and step tracking, default to a card. Show how changing the inputs changes the result. Do not call ask_user for parameters the card can switch between (assume common defaults and add controls), and do not skip a fitting card just to settle for prose or a Markdown table or save a tool round.\n' +
    '- Before your first show_widget call in a conversation, load the `visualize` skill (skill tool) and follow it (in parallel with necessary lookups). Read reference files only when needed.\n' +
    '- Use unique IDs across controls and graphics. Check finite readouts and positions at the default and both extremes. For geometric proofs prefer exact, labeled diagrams over unchecked animation.\n' +
    '- A card is part of the reply, not a background tool step: place surrounding prose beside the card instead of saving all explanation for the end, and let the card carry its own data without re-listing it in text.\n' +
    '- `html` is a fragment: no <!doctype>, <html>, <head> or <body>. Styles first, then markup, scripts last. Max 1 MB.\n' +
    '- Put the core conclusion and key numbers in your reply prose so readers on text-only surfaces still get the takeaway.\n' +
    '- The result does not echo the HTML. On a validation error, correct the cause and retry once. If that fails, give the answer in text.',
  schema: Type.Object({
    title: Type.String({ description: 'Short card title, at most 120 characters.' }),
    html: Type.String({ description: 'The HTML fragment to render.' }),
  }),
} as const satisfies ToolDefinition;
export type ShowWidgetToolInput = Static<typeof ShowWidgetToolDef.schema>;

export type ShowWidgetErrorCode =
  | 'incomplete_arguments'
  | 'empty_html'
  | 'not_a_fragment'
  | 'too_large'
  | 'unclosed_block'
  | 'duplicate_id'
  | 'non_finite_value'
  | 'invalid_chart_config';

export type ShowWidgetValidation =
  | { ok: true; htmlBytes: number; htmlSha256: string }
  | { ok: false; error: ShowWidgetErrorCode; message: string };

const DOCUMENT_TAG = /<!doctype\b|<(?:html|head|body)(?=[\s/>])/iu;
const VIZ_CHART_BLOCK = /<viz-chart\b[^>]*>([\s\S]*?)<\/viz-chart>/giu;
const VIZ_CHART_JSON_SCRIPT =
  /<script\b[^>]*type\s*=\s*["']application\/json["'][^>]*>([\s\S]*?)<\/script>/iu;

const SUPPORTED_CHART_TYPES = new Set([
  'line',
  'area',
  'stackedArea',
  'bar',
  'horizontalBar',
  'stackedBar',
  'horizontalStackedBar',
  'stackedBar100',
  'horizontalStackedBar100',
  'sparkline',
  'scatter',
  'pie',
  'histogram',
  'waterfall',
  'heatmap',
  'leaderboard',
  'rankedList',
  'funnel',
  'boxPlot',
  'sankey',
]);
const CARTESIAN_CHART_TYPES = new Set([
  'line',
  'area',
  'stackedArea',
  'bar',
  'stackedBar',
  'stackedBar100',
  'sparkline',
  'scatter',
  'waterfall',
]);
const HORIZONTAL_BAR_TYPES = new Set([
  'horizontalBar',
  'horizontalStackedBar',
  'horizontalStackedBar100',
]);
const CATEGORY_VALUE_TYPES = new Set(['pie', 'leaderboard', 'rankedList', 'funnel']);
const BOX_PLOT_SUMMARY_FIELDS = [
  'minimum',
  'lowerQuartile',
  'median',
  'upperQuartile',
  'maximum',
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRowValue(row: unknown, columnIndexMap: Map<string, number> | null, col: string): unknown {
  if (Array.isArray(row)) {
    const idx = columnIndexMap?.get(col);
    return idx === undefined ? undefined : row[idx];
  }
  return isPlainObject(row) ? row[col] : undefined;
}

function checkLogScaleValues(
  rows: unknown[],
  columnIndexMap: Map<string, number> | null,
  fields: string[],
  axisName: 'x' | 'y',
): string | null {
  for (const field of fields) {
    for (let i = 0; i < rows.length; i += 1) {
      const cell = readRowValue(rows[i], columnIndexMap, field);
      if (cell === null || cell === undefined || cell === '') continue;
      const num = typeof cell === 'number' ? cell : Number(cell);
      if (Number.isFinite(num) && num <= 0) {
        return `spec.${axisName}Scale "log" requires values > 0 (found ${num} in column "${field}" at row ${i + 1}).`;
      }
    }
  }
  return null;
}

function validateSingleChartConfig(raw: unknown): string | null {
  if (!isPlainObject(raw)) return 'chart config must be an object.';
  if (typeof raw.id !== 'string' || !raw.id.trim()) return 'chart id must be non-empty text.';
  if (typeof raw.title !== 'string' || !raw.title.trim()) return 'chart title must be non-empty text.';
  if (!isPlainObject(raw.spec) || typeof raw.spec.type !== 'string') {
    return 'spec.type is required.';
  }
  const spec = raw.spec;
  const type = spec.type as string;
  if (!SUPPORTED_CHART_TYPES.has(type)) {
    return `unsupported spec.type "${type}".`;
  }
  if (!Array.isArray(raw.rows)) return 'rows must be an array.';
  if (raw.rows.length > 2_000) return 'at most 2000 rows per chart.';

  let columns: string[] | null = null;
  let columnIndexMap: Map<string, number> | null = null;
  if (raw.columns !== undefined) {
    if (!Array.isArray(raw.columns) || raw.columns.length === 0) {
      return 'columns must be a non-empty array.';
    }
    const seen = new Set<string>();
    for (const col of raw.columns) {
      if (typeof col !== 'string' || !col.trim()) return 'column names must be non-empty text.';
      if (seen.has(col)) return `duplicate column "${col}".`;
      seen.add(col);
    }
    columns = raw.columns as string[];
    columnIndexMap = new Map(columns.map((col, idx) => [col, idx]));
    for (let i = 0; i < raw.rows.length; i += 1) {
      const row = raw.rows[i];
      if (Array.isArray(row)) {
        if (row.length !== columns.length) {
          return `row ${i + 1} must have ${columns.length} values matching columns.`;
        }
      } else if (!isPlainObject(row)) {
        return `row ${i + 1} must be an array or object.`;
      }
    }
  } else {
    const inferred = new Set<string>();
    for (let i = 0; i < raw.rows.length; i += 1) {
      const row = raw.rows[i];
      if (!isPlainObject(row)) return `row ${i + 1} must be an object when columns is omitted.`;
      for (const key of Object.keys(row)) inferred.add(key);
    }
    if (raw.rows.length > 0) columns = [...inferred];
  }

  const knownCols = columns ? new Set(columns) : null;
  const checkCol = (field: unknown, label: string): string | null => {
    if (typeof field !== 'string' || !field.trim()) return `${label} must name a column.`;
    if (knownCols && !knownCols.has(field)) return `${label}: column "${field}" not found.`;
    return null;
  };
  const checkColsList = (field: unknown, label: string): string[] | string => {
    const items = Array.isArray(field) ? field : [field];
    if (items.length === 0) return `${label} must name at least one column.`;
    const out: string[] = [];
    for (const item of items) {
      const err = checkCol(item, label);
      if (err) return err;
      out.push(item as string);
    }
    return out;
  };

  let xFields: string[] = [];
  let yFields: string[] = [];

  if (CARTESIAN_CHART_TYPES.has(type)) {
    const xErr = checkCol(spec.x, 'spec.x');
    if (xErr) return xErr;
    xFields = [spec.x as string];
    const yRes = checkColsList(spec.y, 'spec.y');
    if (typeof yRes === 'string') return yRes;
    yFields = yRes;
    if (spec.series !== undefined) {
      const sErr = checkCol(spec.series, 'spec.series');
      if (sErr) return sErr;
    }
  } else if (HORIZONTAL_BAR_TYPES.has(type)) {
    const yErr = checkCol(spec.y, 'spec.y');
    if (yErr) return yErr;
    yFields = [spec.y as string];
    const xRes = checkColsList(spec.x, 'spec.x');
    if (typeof xRes === 'string') return xRes;
    xFields = xRes;
    if (spec.series !== undefined) {
      const sErr = checkCol(spec.series, 'spec.series');
      if (sErr) return sErr;
    }
  } else if (CATEGORY_VALUE_TYPES.has(type)) {
    const cErr = checkCol(spec.category, 'spec.category');
    if (cErr) return cErr;
    const vErr = checkCol(spec.value, 'spec.value');
    if (vErr) return vErr;
  } else if (type === 'heatmap') {
    const xErr = checkCol(spec.x, 'spec.x');
    if (xErr) return xErr;
    const yErr = checkCol(spec.y, 'spec.y');
    if (yErr) return yErr;
    const vErr = checkCol(spec.value, 'spec.value');
    if (vErr) return vErr;
  } else if (type === 'histogram') {
    if (spec.input === 'binned') {
      if (!isPlainObject(spec.x)) return 'binned histogram requires spec.x { lower, upper, label }.';
      for (const part of ['lower', 'upper', 'label'] as const) {
        const err = checkCol(spec.x[part], `spec.x.${part}`);
        if (err) return err;
      }
      const yErr = checkCol(spec.y, 'spec.y');
      if (yErr) return yErr;
      yFields = [spec.y as string];
    } else {
      const xErr = checkCol(spec.x, 'spec.x');
      if (xErr) return xErr;
      xFields = [spec.x as string];
    }
  } else if (type === 'boxPlot') {
    const xErr = checkCol(spec.x, 'spec.x');
    if (xErr) return xErr;
    if (spec.y !== undefined) {
      const yErr = checkCol(spec.y, 'spec.y');
      if (yErr) return yErr;
      yFields = [spec.y as string];
    } else {
      for (const field of BOX_PLOT_SUMMARY_FIELDS) {
        const err = checkCol(field, `boxPlot.${field}`);
        if (err) return `boxPlot without spec.y requires column "${field}".`;
      }
      yFields = [...BOX_PLOT_SUMMARY_FIELDS];
    }
  } else if (type === 'sankey') {
    if (!Array.isArray(spec.stages) || spec.stages.length < 2 || spec.stages.length > 4) {
      return 'sankey spec.stages must have 2 to 4 stage columns.';
    }
    for (const stage of spec.stages) {
      const err = checkCol(stage, 'spec.stages');
      if (err) return err;
    }
    const vErr = checkCol(spec.value, 'spec.value');
    if (vErr) return vErr;
  }

  if (spec.uncertainty !== undefined) {
    if (!isPlainObject(spec.uncertainty)) return 'spec.uncertainty must be an object.';
    const lErr = checkCol(spec.uncertainty.lower, 'spec.uncertainty.lower');
    if (lErr) return lErr;
    const uErr = checkCol(spec.uncertainty.upper, 'spec.uncertainty.upper');
    if (uErr) return uErr;
  }

  if (spec.xScale === 'log' && xFields.length > 0) {
    const logErr = checkLogScaleValues(raw.rows, columnIndexMap, xFields, 'x');
    if (logErr) return logErr;
  }
  if (spec.yScale === 'log' && yFields.length > 0) {
    const logErr = checkLogScaleValues(raw.rows, columnIndexMap, yFields, 'y');
    if (logErr) return logErr;
  }

  return null;
}

/**
 * 静态检查 HTML 片段中内联 `<viz-chart><script type="application/json">…</script></viz-chart>` 的结构合法性，
 * 在工具调用返回时直接发现字段拼写错、JSON 语法错或 log 轴非正值，让模型当轮纠偏。
 */
function validateEmbeddedVizCharts(html: string): string | null {
  VIZ_CHART_BLOCK.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = VIZ_CHART_BLOCK.exec(html)) !== null) {
    const inner = match[1] ?? '';
    const scriptMatch = VIZ_CHART_JSON_SCRIPT.exec(inner);
    if (!scriptMatch) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse((scriptMatch[1] ?? '').trim());
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return `<viz-chart> JSON is invalid: ${reason}`;
    }
    if (isPlainObject(parsed) && parsed.charts !== undefined) {
      if (!Array.isArray(parsed.charts) || parsed.charts.length < 2 || parsed.charts.length > 3) {
        return '<viz-chart> comparison charts must have 2 or 3 items.';
      }
      const ids = new Set<string>();
      for (const item of parsed.charts) {
        const err = validateSingleChartConfig(item);
        if (err) return `<viz-chart> config error: ${err}`;
        const id = (item as Record<string, unknown>).id as string;
        if (ids.has(id)) return `<viz-chart> comparison charts must have distinct ids ("${id}").`;
        ids.add(id);
      }
    } else {
      const err = validateSingleChartConfig(parsed);
      if (err) return `<viz-chart> config error: ${err}`;
    }
  }
  return null;
}

function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

const SVG_GEOMETRY = /^(?:[xy][12]?|[cd][xy]|r[xy]?|width|height|viewBox|points|d|transform)$/u;

function hasNonFiniteNumber(value: string): boolean {
  // 路径指令和长度单位可紧邻数字。按数值读取，连同溢出的科学计数法一起检查。
  const numbers = /[+-]?(?:NaN|Infinity|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/giu;
  for (const [literal] of value.matchAll(numbers)) {
    if (!Number.isFinite(Number(literal))) return true;
  }
  return false;
}

function invalidGeometry(name: string, value: string): boolean {
  if (!SVG_GEOMETRY.test(name)) return false;
  if (!value.includes('(')) return hasNonFiniteNumber(value);
  // CSS 变量名、回退值和数学表达式要由浏览器求值。仅检查没有嵌套表达式的 SVG 变换参数。
  if (name !== 'transform') return false;
  const transforms = /(?:matrix|translate|scale|rotate|skew[xy])\(([^()]*)\)/giu;
  for (const [, args] of value.matchAll(transforms)) {
    if (args && hasNonFiniteNumber(args)) return true;
  }
  return false;
}

// 按浏览器的片段解析规则检查实际节点。脚本、注释和 template 的内容不属于当前文档的 ID 空间。
function validateWidgetMarkup(html: string): Extract<ShowWidgetValidation, { ok: false }> | null {
  const ids = new Set<string>();
  const pending = parseFragment(html).childNodes.slice();
  for (const node of pending) {
    if (!('tagName' in node)) continue;
    for (const child of node.childNodes) pending.push(child);
    const svg =
      node.namespaceURI === htmlSpec.NS.SVG &&
      !/^(?:metadata|title|desc|script|style)$/u.test(node.tagName);
    const numericInput =
      node.namespaceURI === htmlSpec.NS.HTML &&
      node.tagName === 'input' &&
      node.attrs.some(({ name, value }) => name === 'type' && /^(?:number|range)$/iu.test(value));
    for (const { name, value, prefix } of node.attrs) {
      if (prefix || !value) continue;
      if (name === 'id') {
        if (ids.has(value)) {
          return {
            ok: false,
            error: 'duplicate_id',
            message: `Duplicate id ${JSON.stringify(value.slice(0, 80))}. Give controls and graphics distinct IDs and update the matching references.`,
          };
        }
        ids.add(value);
      }
      const inputNumber = numericInput && /^(?:value|min|max|step)$/u.test(name);
      if ((svg && invalidGeometry(name, value)) || (inputNumber && hasNonFiniteNumber(value))) {
        return {
          ok: false,
          error: 'non_finite_value',
          message: `Non-finite ${name} on <${node.tagName}>. Check input references, units and divisors. Supply finite values at the default and both extremes.`,
        };
      }
    }
  }
  return null;
}

/**
 * 参数到齐后的完整性校验（方案 13.1 ①）。不信 stop_reason：网关对被截断的输出也可能返回 tool_use，
 * 所以逐项检查内容本身。
 */
export function validateShowWidgetInput(input: unknown): ShowWidgetValidation {
  const record =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : null;
  if (!record || typeof record.title !== 'string' || typeof record.html !== 'string') {
    return {
      ok: false,
      error: 'incomplete_arguments',
      message:
        'The arguments were cut off or are missing title/html. Use built-in controls and one shared template for repeated elements. Supply the complete fragment.',
    };
  }
  const { title, html } = record;
  const meaningful = html.replace(/<!--[\s\S]*?(?:-->|$)/gu, '').trim();
  if (!meaningful) {
    return { ok: false, error: 'empty_html', message: 'html is empty. Provide the widget markup.' };
  }
  if (DOCUMENT_TAG.test(html)) {
    return {
      ok: false,
      error: 'not_a_fragment',
      message: 'Output only a fragment: remove <!doctype>, <html>, <head> and <body>.',
    };
  }
  const htmlBytes = Buffer.byteLength(html, 'utf8');
  if (htmlBytes > SHOW_WIDGET_LIMITS.htmlBytes) {
    return {
      ok: false,
      error: 'too_large',
      message: `html is ${htmlBytes} bytes; the limit is 1 MB. Generate repeated markup from shared data and reuse built-in styles.`,
    };
  }
  if (title.length > SHOW_WIDGET_LIMITS.titleChars) {
    return { ok: false, error: 'too_large', message: 'title is longer than 120 characters.' };
  }
  for (const tag of ['script', 'style'] as const) {
    const opened = countMatches(meaningful, new RegExp(`<${tag}(?=[\\s>])`, 'giu'));
    const closed = countMatches(meaningful, new RegExp(`</${tag}\\s*>`, 'giu'));
    if (opened !== closed) {
      return {
        ok: false,
        error: 'unclosed_block',
        message: `A <${tag}> block is not closed. Close every <${tag}>.`,
      };
    }
  }
  const markupError = validateWidgetMarkup(html);
  if (markupError) return markupError;
  const chartError = validateEmbeddedVizCharts(meaningful);
  if (chartError) {
    return {
      ok: false,
      error: 'invalid_chart_config',
      message: `${chartError} Fix the <viz-chart> JSON.`,
    };
  }
  return {
    ok: true,
    htmlBytes,
    htmlSha256: createHash('sha256').update(html, 'utf8').digest('hex'),
  };
}

/** 工具结果里给宿主看的完整性信息；只进 details，不回给模型。 */
export interface ShowWidgetResultDetails {
  ok: true;
  genUi: { version: 1; htmlBytes: number; htmlSha256: string };
}

function showWidgetResult(widgetId: string, details: ShowWidgetResultDetails): ToolResult {
  const text = JSON.stringify({ ok: true, widgetId });
  return {
    tool_name: SHOW_WIDGET_TOOL_NAME,
    text,
    content: [{ type: 'text', text }],
    details: details as unknown as Record<string, unknown>,
  };
}

function showWidgetFailure(error: ShowWidgetErrorCode, message: string): ToolResult {
  return desktopToolFailure(SHOW_WIDGET_TOOL_NAME, 'INVALID_ARGUMENT', `${error}: ${message}`);
}

export function buildLocalGenUiTools(): LocalRuntimeTool[] {
  const showWidget = defineRuntimeTool({
    ...ShowWidgetToolDef,
    execute: async (ctx: LocalRuntimeToolContext, input: ShowWidgetToolInput) => {
      const checked = validateShowWidgetInput(input);
      if (!checked.ok) return showWidgetFailure(checked.error, checked.message);
      return showWidgetResult(ctx.toolCallId ?? '', {
        ok: true,
        genUi: { version: 1, htmlBytes: checked.htmlBytes, htmlSha256: checked.htmlSha256 },
      });
    },
  }) as LocalRuntimeTool;
  return [showWidget];
}
