import { describe, expect, it } from 'vitest';

import {
  isLegacyManagedMinimaxCustomProvider,
  isUnmanagedCatalogModel,
  resolveBuiltinCatalogProviderKind,
  resolveCustomCatalogProviderKind,
} from '../../src/byok-model-policy.js';

describe('byok-model-policy', () => {
  it('classifies builtin and custom provider kinds consistently', () => {
    expect(
      resolveBuiltinCatalogProviderKind({
        authMode: 'managed-login',
        usesMinimaxApiKeyRoute: false,
      }),
    ).toBe('minimax-managed');
    expect(
      resolveBuiltinCatalogProviderKind({
        authMode: 'managed-login',
        usesMinimaxApiKeyRoute: true,
      }),
    ).toBe('minimax-api-key');
    expect(
      resolveBuiltinCatalogProviderKind({
        authMode: 'api-key',
        usesMinimaxApiKeyRoute: false,
      }),
    ).toBe('minimax-api-key');
    expect(
      resolveBuiltinCatalogProviderKind({
        authMode: 'oauth',
        usesMinimaxApiKeyRoute: false,
      }),
    ).toBe('oauth');

    expect(resolveCustomCatalogProviderKind({})).toBe('custom');
    expect(resolveCustomCatalogProviderKind({ kind: 'oauth' })).toBe('oauth');
    expect(resolveCustomCatalogProviderKind({ authMode: 'oauth' })).toBe('oauth');
    expect(
      resolveCustomCatalogProviderKind({ providerKey: 'minimax-legacy', kind: 'oauth' }),
    ).toBe('oauth');
    expect(
      resolveCustomCatalogProviderKind({ providerKey: 'minimax-legacy-2', authMode: 'oauth' }),
    ).toBe('oauth');
  });

  it.each([
    ['minimax-legacy', undefined, true, 'minimax-managed'],
    [
      'custom_provider:minimax-legacy',
      'https://agent.minimax.cn/mavis/api/v1/llm/v1',
      true,
      'minimax-managed',
    ],
    [
      'minimax-legacy-2',
      'https://agent.minimaxi.com/mavis/api/v1/llm/v1',
      true,
      'minimax-managed',
    ],
    ['minimax-legacy', 'https://code.minimax.cn/mavis/api/v1/llm/v1', true, 'minimax-managed'],
    ['minimax-legacy', 'https://code.minimax.io/mavis/api/v1/llm/v1', true, 'minimax-managed'],
    ['minimax-legacy', 'https://agent.minimax.io/mavis/api/v1/llm/v1', true, 'minimax-managed'],
    ['minimax-legacy', 'https://code.minimax.cn:8443/v1', false, 'custom'],
    ['minimax-legacy', 'https://code.minimax.io.example.org/v1', false, 'custom'],
    ['minimax-legacy', 'https://api.minimaxi.com/v1', false, 'custom'],
    ['minimax-legacy-2', 'https://proxy.example/v1', false, 'custom'],
    [
      'minimax-legacy',
      'https://user:pass@agent.minimax.cn/mavis/api/v1/llm/v1',
      false,
      'custom',
    ],
    ['minimax-legacy', 'https://agent.minimax.cn:8443/mavis/api/v1/llm/v1', false, 'custom'],
    ['work', 'https://agent.minimax.cn/mavis/api/v1/llm/v1', false, 'custom'],
  ])(
    'classifies legacy managed MiniMax alias %s (%s) -> legacy=%s, kind=%s',
    (providerKey, baseURL, expectedLegacy, expectedKind) => {
      expect(isLegacyManagedMinimaxCustomProvider(providerKey, baseURL)).toBe(expectedLegacy);
      const kind = resolveCustomCatalogProviderKind({ providerKey, baseURL });
      expect(kind).toBe(expectedKind);
      expect(
        isUnmanagedCatalogModel({
          providerSource: 'custom_provider',
          providerKind: kind,
        }),
      ).toBe(!expectedLegacy);
    },
  );

  it('recognizes unmanaged catalog models only from explicit catalog metadata and fails closed otherwise', () => {
    expect(isUnmanagedCatalogModel(undefined)).toBe(false);
    expect(isUnmanagedCatalogModel(null)).toBe(false);
    // Display-only candidate placeholder carrying providerID/modelID without catalog metadata fails closed.
    expect(isUnmanagedCatalogModel({})).toBe(false);

    expect(
      isUnmanagedCatalogModel({
        providerKind: 'minimax-managed',
        providerSource: 'provider',
      }),
    ).toBe(false);
    // Legacy managed alias under custom_provider source still resolves to managed via providerKind.
    expect(
      isUnmanagedCatalogModel({
        providerKind: 'minimax-managed',
        providerSource: 'custom_provider',
      }),
    ).toBe(false);
    expect(
      isUnmanagedCatalogModel({
        providerKind: 'minimax-api-key',
        providerSource: 'provider',
      }),
    ).toBe(true);
    expect(
      isUnmanagedCatalogModel({
        providerKind: 'custom',
        providerSource: 'custom_provider',
      }),
    ).toBe(true);
    expect(
      isUnmanagedCatalogModel({
        providerKind: 'oauth',
        providerSource: 'provider',
      }),
    ).toBe(true);
    expect(isUnmanagedCatalogModel({ providerSource: 'custom_provider' })).toBe(true);
    expect(isUnmanagedCatalogModel({ providerSource: 'minimax_api' })).toBe(true);
    expect(isUnmanagedCatalogModel({ providerSource: 'provider' })).toBe(false);
  });
});
