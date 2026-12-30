import { HTTP_FETCH_LIMITS } from '../quota.js';

/** `undefined` when the body is over the limit; nothing past the limit is kept. */
export async function readContent(
  response: Response,
): Promise<{ readonly text: string; readonly bytes: number } | undefined> {
  if (!response.body) return { text: '', bytes: 0 };
  const { responseMaxBytes } = HTTP_FETCH_LIMITS;
  const reader = response.body.getReader();
  if (Number(response.headers.get('content-length')) > responseMaxBytes) {
    await discard(reader);
    return undefined;
  }
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    bytes += read.value.byteLength;
    if (bytes > responseMaxBytes) {
      await discard(reader);
      return undefined;
    }
    text += decoder.decode(read.value, { stream: true });
  }
  return { text: text + decoder.decode(), bytes };
}

export function responseHeaders(headers: Headers): Readonly<Record<string, string>> {
  const read = new Map<string, string>();
  headers.forEach((value, name) => {
    const earlier = read.get(name);
    // Only `set-cookie` comes more than once.
    read.set(name, earlier === undefined ? value : `${earlier}\n${value}`);
  });
  return Object.fromEntries(read);
}

/** Closes the connection; the call is refused whether or not that succeeds. */
async function discard(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // The stream had already failed.
  }
}
