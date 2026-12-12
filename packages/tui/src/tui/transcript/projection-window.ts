import type { TranscriptCell } from './model.js';

export interface TranscriptProjection {
  readonly cells: readonly TranscriptCell[];
  readonly hiddenTurns: number;
  readonly foldedCells: number;
  readonly visitedCells: number;
  readonly windowRolls: number;
  /** True when `afterCellId` matched in `source` and cells before it were skipped. */
  readonly trimmedFromAnchor?: boolean;
}

export interface TranscriptCellLocation {
  readonly index: number;
  readonly turnIndex: number;
}

export interface TranscriptTurnRange {
  readonly start: number;
  readonly end: number;
}

export interface TranscriptProjectionSource {
  readonly length: number;
  readonly revision?: number;
  /** Only return a revision for cells owned by this source, including their nested data. */
  cellRevision(cell: TranscriptCell): number | undefined;
  /** Optional hook to release large offscreen payloads before a trimmed append-only anchor. */
  evictSettledPayloadsBefore?(anchorId: string): number;
  readonly turnCount: number;
  cellAt(index: number): TranscriptCell | undefined;
  locateCell(id: string): TranscriptCellLocation | undefined;
  turnRange(turnIndex: number): TranscriptTurnRange | undefined;
}

export class TranscriptProjectionWindow {
  private anchorCellId: string | undefined;
  private hiddenTurns = 0;
  private windowRolls = 0;
  /**
   * Append-only projections fix each turn's fold when the turn is first seen.
   * Native terminal history cannot be rewritten, so a growing turn must only
   * extend its visible tail instead of moving the fold boundary.
   */
  private readonly appendOnlyFolds = new Map<string, number>();

  constructor(
    private readonly maxInitialTurns = 30,
    private readonly maxCellsPerTurn = 120,
    private readonly maxProjectedTurns = maxInitialTurns * 2,
    private readonly maxProjectedCells = 1_000,
  ) {}

  /**
   * Project the source into the cells to render. With `appendOnly`, an established
   * window never rolls, drops earlier turns, or re-folds a turn; later cells only
   * extend the projection. Regular terminal mode needs this because rows already
   * written to native scrollback cannot be changed in place.
   */
  project(
    input: readonly TranscriptCell[] | TranscriptProjectionSource,
    options: { readonly appendOnly?: boolean; readonly afterCellId?: string } = {},
  ): TranscriptProjection {
    const appendOnly = options.appendOnly === true;
    const source = Array.isArray(input)
      ? new ArrayTranscriptProjectionSource(input)
      : (input as TranscriptProjectionSource);
    if (source.length === 0) {
      this.reset();
      return {
        cells: [],
        hiddenTurns: 0,
        foldedCells: 0,
        visitedCells: 0,
        windowRolls: 0,
      };
    }
    const turnCount = source.turnCount;
    const afterCellId = appendOnly ? options.afterCellId : undefined;
    if (this.anchorCellId) {
      const anchor = source.locateCell(this.anchorCellId);
      if (anchor && appendOnly) {
        this.hiddenTurns = anchor.turnIndex;
        return this.projectTurns(source, turnCount, anchor.turnIndex, true, false, afterCellId);
      }
      if (anchor) {
        const projectedTurns = turnCount - anchor.turnIndex;
        const projectedTurnLimit = Math.max(
          normalizeLimit(this.maxInitialTurns),
          normalizeLimit(this.maxProjectedTurns),
        );
        if (projectedTurns <= projectedTurnLimit) {
          this.hiddenTurns = anchor.turnIndex;
          return this.projectTurns(source, turnCount, anchor.turnIndex);
        }
        this.windowRolls += 1;
        return this.anchorTrailingWindow(source, turnCount, appendOnly, afterCellId);
      }
      this.anchorCellId = undefined;
      this.hiddenTurns = 0;
    }

    return this.anchorTrailingWindow(source, turnCount, appendOnly, afterCellId);
  }

  reset(): void {
    this.anchorCellId = undefined;
    this.hiddenTurns = 0;
    this.windowRolls = 0;
    this.appendOnlyFolds.clear();
  }

  private anchorTrailingWindow(
    source: TranscriptProjectionSource,
    turnCount: number,
    appendOnly: boolean,
    afterCellId?: string,
  ): TranscriptProjection {
    // A new window starts a new fold baseline.
    this.appendOnlyFolds.clear();
    const retainedTurns = normalizeLimit(this.maxInitialTurns);
    const firstTurn = Math.max(0, turnCount - retainedTurns);
    const range = source.turnRange(firstTurn);
    this.anchorCellId = range ? source.cellAt(range.start)?.id : undefined;
    this.hiddenTurns = firstTurn;
    return this.projectTurns(source, turnCount, firstTurn, appendOnly, true, afterCellId);
  }

  private projectTurns(
    source: TranscriptProjectionSource,
    turnCount: number,
    firstTurn: number,
    appendOnly = false,
    establishing = false,
    afterCellId?: string,
  ): TranscriptProjection {
    const limit = Math.max(2, normalizeLimit(this.maxCellsPerTurn));
    const cellBudget = Math.max(limit + 1, normalizeLimit(this.maxProjectedCells));
    // An established append-only window keeps every turn it already shows.
    const applyBudget = !appendOnly || establishing;
    let effectiveFirstTurn = applyBudget ? turnCount : firstTurn;
    let projectedCellCount = 0;
    for (let turnIndex = turnCount - 1; applyBudget && turnIndex >= firstTurn; turnIndex -= 1) {
      const range = source.turnRange(turnIndex);
      if (!range) continue;
      const turnLength = Math.max(0, range.end - range.start);
      const turnProjectionSize = turnLength <= limit ? turnLength : limit + 1;
      if (projectedCellCount > 0 && projectedCellCount + turnProjectionSize > cellBudget) break;
      effectiveFirstTurn = turnIndex;
      projectedCellCount += turnProjectionSize;
    }
    if (effectiveFirstTurn > firstTurn) {
      const range = source.turnRange(effectiveFirstTurn);
      this.anchorCellId = range ? source.cellAt(range.start)?.id : this.anchorCellId;
      this.hiddenTurns = effectiveFirstTurn;
    }

    const afterLocation =
      !establishing && appendOnly && afterCellId ? source.locateCell(afterCellId) : undefined;
    const skipBefore =
      afterLocation && afterLocation.turnIndex >= effectiveFirstTurn ? afterLocation : undefined;
    const startTurn = skipBefore ? skipBefore.turnIndex : effectiveFirstTurn;

    let projected: TranscriptCell[] = [];
    let foldedCells = 0;
    let visitedCells = 0;
    let trimmedFromAnchor = false;
    for (let turnIndex = startTurn; turnIndex < turnCount; turnIndex += 1) {
      const range = source.turnRange(turnIndex);
      if (!range || range.end <= range.start) continue;
      const turnLength = range.end - range.start;
      const first = source.cellAt(range.start);
      visitedCells += 1;
      if (!first) continue;
      const turn = first.turnId?.trim() || `cell:${first.id}`;
      let hidden = turnLength <= limit ? 0 : turnLength - limit;
      if (appendOnly) {
        const fixed = this.appendOnlyFolds.get(turn);
        if (fixed === undefined) this.appendOnlyFolds.set(turn, hidden);
        else hidden = Math.min(fixed, Math.max(0, turnLength - 1));
      }
      if (hidden === 0) {
        if (skipBefore && turnIndex === skipBefore.turnIndex && skipBefore.index > range.start) {
          // `trimmedBeforeCellId` is only chosen at a PTC-safe cut boundary, so skipping
          // directly to `skipBefore.index` yields the exact suffix without scanning prefix cells.
          for (let index = skipBefore.index; index < range.end; index += 1) {
            const cell = source.cellAt(index);
            visitedCells += 1;
            if (cell) projected.push(cell);
          }
          trimmedFromAnchor = true;
          continue;
        }
        if (skipBefore && turnIndex === skipBefore.turnIndex && skipBefore.index === range.start) {
          trimmedFromAnchor = true;
        }
        projected.push(first);
        for (let index = range.start + 1; index < range.end; index += 1) {
          const cell = source.cellAt(index);
          visitedCells += 1;
          if (cell) projected.push(cell);
        }
        continue;
      }

      const tail: TranscriptCell[] = [];
      for (let index = range.start + 1 + hidden; index < range.end; index += 1) {
        const cell = source.cellAt(index);
        visitedCells += 1;
        if (cell) tail.push(cell);
      }
      const parents = foldedPtcParents(
        source,
        first,
        range.start + 1,
        range.start + 1 + hidden,
        tail,
      );
      visitedCells += parents.visited;
      const folded = hidden - parents.cells.length - parents.children.length;
      const turnCells: TranscriptCell[] = [
        parents.first,
        ...(folded > 0
          ? [
              {
                id: `projection-fold:${turn}:${tail[0]?.id ?? first.id}`,
                kind: 'final-summary' as const,
                status: 'succeeded' as const,
                content: `… ${folded} earlier steps folded`,
                createdAtMs: first.createdAtMs,
                updatedAtMs: tail[0]?.updatedAtMs ?? first.updatedAtMs,
                ...(first.turnId ? { turnId: first.turnId } : {}),
              },
            ]
          : []),
        ...parents.cells,
        ...parents.children,
        ...tail,
      ];
      if (skipBefore && turnIndex === skipBefore.turnIndex && afterCellId) {
        const firstKept = turnCells.findIndex((cell) => cell.id === afterCellId);
        if (firstKept >= 0) {
          projected.push(...turnCells.slice(firstKept));
          trimmedFromAnchor = true;
        } else {
          projected.push(...turnCells);
        }
      } else {
        projected.push(...turnCells);
      }
      foldedCells += folded;
    }
    if (!trimmedFromAnchor && afterCellId) {
      const firstKept = projected.findIndex((cell) => cell.id === afterCellId);
      if (firstKept >= 0) {
        projected = projected.slice(firstKept);
        trimmedFromAnchor = true;
      }
    }
    return {
      cells: projected,
      hiddenTurns: this.hiddenTurns,
      foldedCells,
      visitedCells,
      windowRolls: this.windowRolls,
      ...(trimmedFromAnchor ? { trimmedFromAnchor: true } : {}),
    };
  }
}

class ArrayTranscriptProjectionSource implements TranscriptProjectionSource {
  readonly turnCount: number;
  private readonly turnStarts: number[] = [];
  private readonly locations = new Map<string, TranscriptCellLocation>();

  constructor(private readonly cells: readonly TranscriptCell[]) {
    let previousTurn: string | undefined;
    let turnIndex = -1;
    cells.forEach((cell, index) => {
      const turn = turnKey(cell);
      if (turn !== previousTurn) {
        this.turnStarts.push(index);
        turnIndex += 1;
      }
      this.locations.set(cell.id, { index, turnIndex });
      previousTurn = turn;
    });
    this.turnCount = this.turnStarts.length;
  }

  get length(): number {
    return this.cells.length;
  }

  cellRevision(): undefined {
    return undefined;
  }

  cellAt(index: number): TranscriptCell | undefined {
    return this.cells[index];
  }

  locateCell(id: string): TranscriptCellLocation | undefined {
    return this.locations.get(id);
  }

  turnRange(turnIndex: number): TranscriptTurnRange | undefined {
    const start = this.turnStarts[turnIndex];
    if (start === undefined) return undefined;
    return {
      start,
      end: this.turnStarts[turnIndex + 1] ?? this.cells.length,
    };
  }
}

/** Failed or interrupted child calls kept per program when a turn is folded. */
const FOLDED_PTC_PROBLEM_CHILD_LIMIT = 3;

/**
 * A PTC program can make more child calls than one turn keeps visible. Keep the
 * outer `run_code` cell of a visible child so the children still render under
 * their program instead of as unrelated top-level rows. Its folded children
 * stay counted on the kept program, and the failed or interrupted ones stay
 * visible, so a fold never turns a failed program into a clean summary.
 */
function foldedPtcParents(
  source: TranscriptProjectionSource,
  first: TranscriptCell,
  start: number,
  end: number,
  tail: readonly TranscriptCell[],
): {
  readonly first: TranscriptCell;
  readonly cells: TranscriptCell[];
  readonly children: TranscriptCell[];
  readonly visited: number;
} {
  const visible = new Set(tail.flatMap((cell) => (cell.toolCallId ? [cell.toolCallId] : [])));
  const missing = new Set(
    tail.flatMap((cell) =>
      cell.parentToolCallId && !visible.has(cell.parentToolCallId) ? [cell.parentToolCallId] : [],
    ),
  );
  if (missing.size === 0) return { first, cells: [], children: [], visited: 0 };
  const programs = new Map<string, { cell: TranscriptCell; kept: number } & Counts>();
  // The turn's first cell always stays projected, and it may be the program itself.
  if (first.toolCallId && missing.has(first.toolCallId)) {
    programs.set(first.toolCallId, { cell: first, kept: 0, calls: 0, failed: 0, interrupted: 0 });
  }
  const children: TranscriptCell[] = [];
  let visited = 0;
  // Children follow their program, so one pass sees the program first.
  for (let index = start; index < end; index += 1) {
    const cell = source.cellAt(index);
    visited += 1;
    if (!cell) continue;
    if (cell.toolCallId && missing.has(cell.toolCallId)) {
      programs.set(cell.toolCallId, { cell, kept: 0, calls: 0, failed: 0, interrupted: 0 });
      continue;
    }
    const program = cell.parentToolCallId ? programs.get(cell.parentToolCallId) : undefined;
    if (!program) continue;
    const problem = foldedChildProblem(cell, program.cell);
    if (problem && program.kept < FOLDED_PTC_PROBLEM_CHILD_LIMIT) {
      program.kept += 1;
      children.push(cell);
      continue;
    }
    program.calls += 1;
    if (problem === 'failed') program.failed += 1;
    if (problem === 'interrupted') program.interrupted += 1;
  }
  const annotate = ({ cell, calls, failed, interrupted }: { cell: TranscriptCell } & Counts) =>
    calls > 0 ? { ...cell, ptcFoldedChildren: { calls, failed, interrupted } } : cell;
  let projectedFirst = first;
  const cells: TranscriptCell[] = [];
  for (const program of programs.values()) {
    if (program.cell === first) projectedFirst = annotate(program);
    else cells.push(annotate(program));
  }
  return { first: projectedFirst, cells, children, visited };
}

interface Counts {
  calls: number;
  failed: number;
  interrupted: number;
}

function foldedChildProblem(
  child: TranscriptCell,
  program: TranscriptCell,
): 'failed' | 'interrupted' | undefined {
  if (child.status === 'failed') return 'failed';
  if (child.status === 'cancelled') return 'interrupted';
  const childOpen =
    child.status === 'pending' || child.status === 'running' || child.status === 'blocked';
  const programOpen =
    program.status === 'pending' || program.status === 'running' || program.status === 'blocked';
  return childOpen && !programOpen ? 'interrupted' : undefined;
}

function turnKey(cell: TranscriptCell): string {
  return cell.turnId?.trim() || `cell:${cell.id}`;
}

function normalizeLimit(value: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 1;
}
