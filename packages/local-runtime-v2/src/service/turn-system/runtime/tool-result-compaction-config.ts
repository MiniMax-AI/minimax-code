import { parseToolResultCompactionConfig } from '@mavis/config';
import type { ToolResultCompactionConfig } from '@mavis/harness/compaction';

export function createToolResultCompactionConfigGetter(
  readFileConfig: () => unknown,
  readDesktopOverride?: () => ToolResultCompactionConfig | undefined,
): () => ToolResultCompactionConfig {
  const fileConfig = parseToolResultCompactionConfig(readOptionalConfig(readFileConfig));
  const base: Required<ToolResultCompactionConfig> = {
    maxInlineBytes: fileConfig.maxInlineKiB * 1_024,
    mcpDetailsMaxInlineBytes: fileConfig.mcpDetailsMaxInlineKiB * 1_024,
  };
  return () => {
    const override = readOptionalConfig(readDesktopOverride);
    return {
      maxInlineBytes: positiveSafeInteger(override?.maxInlineBytes) ?? base.maxInlineBytes,
      mcpDetailsMaxInlineBytes:
        positiveSafeInteger(override?.mcpDetailsMaxInlineBytes) ?? base.mcpDetailsMaxInlineBytes,
    };
  };
}

function readOptionalConfig<T>(read: (() => T) | undefined): T | undefined {
  try {
    return read?.();
  } catch {
    return undefined;
  }
}

function positiveSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
