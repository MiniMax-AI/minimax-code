export function formatContextWindow(value: number): string {
  if (value >= 1_000_000 && value % 1_000_000 === 0) return `${value / 1_000_000}M`;
  if (value >= 1_000 && value % 1_000 === 0) return `${value / 1_000}K`;
  return String(value);
}

export function normalizeContextWindowOptions(values: readonly number[] | undefined): number[] {
  return [...new Set(values ?? [])].filter((value) => Number.isSafeInteger(value) && value > 0);
}
