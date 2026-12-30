import { BACKDROP_BLUR_MAX, type BackdropGlass } from './sites.js';
import { parseThemeHex } from './theme-derive.js';

export type BackdropGlassCheck =
  | { readonly ok: true; readonly glass: BackdropGlass | false }
  /** `field` is `glass` for a value that is no glass at all, else `glass.<name>`. */
  | { readonly ok: false; readonly field: string };

/**
 * The one shape rule of `backdrop.glass`: the runtime reads an author's argument with it and the
 * window the answer it gets. Only the fields named come back, a tint in canonical hex.
 */
export function checkBackdropGlass(value: unknown): BackdropGlassCheck {
  if (value === false) return { ok: true, glass: false };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, field: 'glass' };
  }
  const { blur, tint, opacity, ...rest } = value as Readonly<Record<string, unknown>>;
  const unknown = Object.keys(rest).find((name) => rest[name] !== undefined);
  if (unknown !== undefined) return { ok: false, field: `glass.${unknown}` };
  if (!isNumberIn(blur, BACKDROP_BLUR_MAX)) return { ok: false, field: 'glass.blur' };
  const hex = typeof tint === 'string' ? parseThemeHex(tint) : undefined;
  if (tint !== undefined && hex === undefined) return { ok: false, field: 'glass.tint' };
  if (!isNumberIn(opacity, 1)) return { ok: false, field: 'glass.opacity' };
  return {
    ok: true,
    glass: {
      ...(blur === undefined ? {} : { blur }),
      ...(hex === undefined ? {} : { tint: hex }),
      ...(opacity === undefined ? {} : { opacity }),
    },
  };
}

/** Absent, or a number from 0 to `max`. */
function isNumberIn(value: unknown, max: number): value is number | undefined {
  return value === undefined || (typeof value === 'number' && value >= 0 && value <= max);
}
