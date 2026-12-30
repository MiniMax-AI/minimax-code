import { deletedScheduleSpace, scheduleSpacePrefix } from '../../coordinator-text/index.js';

/** First prompt line that ties a Bunny schedule to one of its task spaces (agent-tools writes it). */
const SPACE_MARKER = /^<!-- bunny-space:([A-Za-z0-9_-]+) -->(\r?\n)/;

export function matchScheduleSpaceMarker(
  text: string,
):
  | { readonly spaceId: string; readonly newline: string; readonly prefixLength: number }
  | undefined {
  const marker = SPACE_MARKER.exec(text);
  if (!marker?.[1]) return undefined;
  const spaceId = marker[1];
  const newline = marker[2] ?? '\n';
  let prefixLength = marker[0].length;
  while (true) {
    const next = SPACE_MARKER.exec(text.slice(prefixLength));
    if (next?.[1] !== spaceId) break;
    prefixLength += next[0].length;
  }
  return {
    spaceId,
    newline,
    prefixLength,
  };
}

export function scheduleSpaceId(prompt: string): string | undefined {
  return matchScheduleSpaceMarker(prompt)?.spaceId;
}

/**
 * Collapses duplicate leading `<!-- bunny-space:<id> -->` lines for the same spaceId so stored
 * schedule prompts remain canonical even if a model repeats the marker alongside the `space` param.
 */
export function normalizeScheduleSpaceMarkerPrompt(text: string): string {
  const marker = matchScheduleSpaceMarker(text);
  if (!marker) return text;
  const canonicalPrefix = `<!-- bunny-space:${marker.spaceId} -->${marker.newline}`;
  if (marker.prefixLength === canonicalPrefix.length) return text;
  return `${canonicalPrefix}${text.slice(marker.prefixLength)}`;
}

/**
 * The text a Bunny schedule wakes the main conversation with: a stored space marker becomes the
 * space's current name. The spaces are read only when the text carries a marker.
 */
export function renderScheduleSpaceLabel(
  text: string,
  spaces: () => readonly { readonly id: string; readonly name: string }[],
): string {
  const marker = matchScheduleSpaceMarker(text);
  if (!marker) return text;
  const space = spaces().find((candidate) => candidate.id === marker.spaceId);
  // A deleted space must not surface its raw id as if it were a name.
  const label = space ? space.name.replace(/[\r\n]+/g, ' ') : deletedScheduleSpace(marker.spaceId);
  return `${scheduleSpacePrefix(label)}${text.slice(marker.prefixLength)}`;
}
