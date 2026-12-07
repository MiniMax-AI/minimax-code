import type { RuntimeTool } from '@mavis/agent-core/tools';
import { isPtcTurnEnabled as isSharedPtcTurnEnabled } from '@mavis/config';

import type { PtcRunCodeToolOptions } from '../../runner/ptc/run-code-tool.js';

/**
 * This Turn's own gate for a builtin tool PTC adds on top of the filtered
 * inventory, so it is judged by the same rules as the inventory itself. The Turn
 * catalog owns `isReadyTurnToolAllowed`, which reads its own private gates, so
 * it passes the decision in rather than this module importing it: the catalog
 * already imports this module.
 */
export interface PtcCatalogGates {
  readonly isSaveScriptAllowedByTurn: (tool: RuntimeTool) => boolean;
}

/**
 * One Host's mavis split for a PTC Turn: the trimmed top-level mavis plus one
 * run_code tool per command the Host flattens. The Turn catalog's own
 * `PtcMavisToolSplit` is structurally this; spelled out here because the catalog
 * imports this module.
 */
interface PtcMavisSplit {
  readonly direct: RuntimeTool;
  readonly children: readonly RuntimeTool[];
}

/**
 * The Host product rules this module reads off the Turn's raw tool sources.
 * Spelled out rather than picked off `HostToolCatalogRules`, which the Turn
 * catalog declares and which imports this module.
 */
export interface PtcCatalogRules {
  /**
   * run_code child variants. A variant replaces its original in both lists, so
   * it keeps the original's builtin evidence and data type.
   */
  readonly ptcChildVariants?: (
    childTools: readonly RuntimeTool[],
    trustedNativeTools: readonly RuntimeTool[],
  ) => {
    readonly childTools: readonly RuntimeTool[];
    readonly trustedNativeTools: readonly RuntimeTool[];
  };
  readonly runCodeParagraphs?: PtcRunCodeToolOptions['runCodeParagraphs'];
  /**
   * The Host's own mavis split for a PTC Turn. Absent keeps the Desktop split
   * (`createPtcMavisTools`), so a Host that provides none is unchanged.
   */
  readonly ptcMavisTools?: (
    mavis: RuntimeTool,
    facts: { readonly coordinator: boolean },
  ) => PtcMavisSplit;
}

export function isPtcTurnEnabled(requested: boolean): boolean {
  // Same function and the same Session mode as the system prompt's ptc.enabled
  // (agent-profile.ts), so the prompt never promises run_code-only tools on a
  // Turn whose catalog kept them native, or the reverse.
  return isSharedPtcTurnEnabled({ requested });
}
