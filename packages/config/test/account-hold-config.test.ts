import { describe, expect, it } from 'vitest';
import { parseAccountHoldOverride } from '../src/account-hold-config.js';

describe('account hold configuration', () => {
  it.each([
    [{ content_review_enabled: false }, { contentReviewEnabled: false }],
    [{ content_review_enabled: true }, { contentReviewEnabled: true }],
    [{ content_review_enabled: false, future: 'ignored' }, { contentReviewEnabled: false }],
    [{}, {}],
  ])('parses the Apollo override %j', (raw, expected) => {
    expect(parseAccountHoldOverride(raw)).toEqual(expected);
  });

  it.each([
    undefined,
    null,
    false,
    0,
    [],
    'false',
    { content_review_enabled: 'false' },
    { content_review_enabled: 0 },
    { content_review_enabled: null },
    { contentReviewEnabled: false },
  ])('treats %j as no override', (value) => {
    expect(parseAccountHoldOverride(value)).toEqual({});
  });
});
