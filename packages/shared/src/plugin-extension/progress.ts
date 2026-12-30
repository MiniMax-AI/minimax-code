/**
 * How a `Progress` reads its figures. `undefined` means the author did not write the field and
 * `null` that the author wrote a non-finite number (the Worker exit's JSON round trip turns `NaN`
 * and `Infinity` into `null`): a missing `max` is 1, an invalid one means the task has no known end.
 */

export type ProgressState =
  | { readonly kind: 'indeterminate' }
  | { readonly kind: 'determinate'; readonly percent: number };

/** `percent` is a whole number from 0 to 100; only the exact ends read 0 and 100. */
export function resolveProgress(
  value: number | null | undefined,
  max: number | null | undefined,
): ProgressState {
  const total = max === undefined ? 1 : max;
  if (typeof value !== 'number' || !Number.isFinite(value)) return { kind: 'indeterminate' };
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) {
    return { kind: 'indeterminate' };
  }
  // The ends are decided on the figures themselves: a tiny ratio can underflow to 0.
  if (value <= 0) return { kind: 'determinate', percent: 0 };
  if (value >= total) return { kind: 'determinate', percent: 100 };
  const percent = Math.round((value / total) * 100);
  return { kind: 'determinate', percent: Math.min(99, Math.max(1, percent)) };
}
