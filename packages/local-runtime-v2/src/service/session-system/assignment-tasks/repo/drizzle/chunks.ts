const QUERY_CHUNK = 500;

export function chunks<T>(values: readonly T[], size = QUERY_CHUNK): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}
