import { describe, expect, it } from 'vitest';
import { decodeBase64Bytes, encodeBase64Bytes } from '../../src/base64.js';

describe('base64 byte decoding', () => {
  it('encodes just the selected byte range across chunk boundaries and padding lengths', () => {
    const data = Uint8Array.from({ length: 100_000 }, (_, i) => i % 256);
    for (const length of [0, 1, 2, 32767, 32768, 65539]) {
      const bytes = data.subarray(53, 53 + length);
      const encoded = encodeBase64Bytes(bytes);
      expect(encoded).toBe(Buffer.from(bytes).toString('base64'));
      expect(Buffer.compare(bytes, decodeBase64Bytes(encoded))).toBe(0);
    }
  });
  it.each(['', 'a', 'ab', 'abc', '中文', '\0\u00ff'])('decodes the original bytes of %j', (text) => {
    const bytes = new TextEncoder().encode(text);
    const encoded = Buffer.from(bytes).toString('base64');
    expect(decodeBase64Bytes(encoded)).toEqual(bytes);
    expect(decodeBase64Bytes(encoded.replace(/=+$/u, ''))).toEqual(bytes);
  });
  it('retains atob whitespace handling and invalid-input errors', () => {
    expect(decodeBase64Bytes(' YW Jj\n')).toEqual(new Uint8Array([97, 98, 99]));
    for (const value of ['a', 'YWJj!', '===', '_-']) {
      expect(() => decodeBase64Bytes(value)).toThrow();
    }
  });
});
