const MAX_MAP_SIZE = 200;

/** Evict oldest entries when a Map exceeds the size bound. */
export function boundMap<K, V>(map: Map<K, V>, max = MAX_MAP_SIZE): void {
  if (map.size <= max) return;
  const keysToDelete = [...map.keys()].slice(0, map.size - max);
  for (const key of keysToDelete) {
    map.delete(key);
  }
}
