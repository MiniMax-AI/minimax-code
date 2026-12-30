import {
  PLUGIN_APPEARANCE_DECLARATION_PATH,
  type PluginAppearanceContribution,
  type PluginAppearanceValidation,
} from '@mavis/shared/plugin-appearance';
import {
  hasPluginAppearanceItems,
  invalidPluginAppearanceDeclaration,
  validatePluginAppearanceDeclaration,
} from '@mavis/shared/plugin-appearance-validation';

import { readPluginJsonObject, type CanonicalPluginRoot } from '../package/filesystem.js';
import { PluginPackageContractError } from '../package/package-contract.js';
import { PluginReaderError } from '../package/reader-errors.js';
import type { PluginReaderDiagnostic } from '../package/types.js';
import { readAppearanceFileFacts } from './file-facts.js';

export interface AppearanceReadResult {
  readonly appearance?: PluginAppearanceContribution;
  /** The declaration is valid as a whole, also when none of its items is (spec 1.6). */
  readonly declarationValid?: true;
  readonly diagnostics: readonly PluginReaderDiagnostic[];
}

/**
 * Reads `.minimax-plugin/plugin.json#appearance` (spec 1.1, 1.6). Every failure stays inside the
 * appearance: an unreadable or malformed declaration drops all of it, an invalid item drops that
 * item, and both report through the package's reader diagnostics. Never throws for package
 * content, so the package's other capabilities are read as before.
 */
export async function readOptionalAppearanceContribution(
  root: CanonicalPluginRoot,
  declared: unknown,
): Promise<AppearanceReadResult> {
  if (declared === undefined) return { diagnostics: [] };
  const validation =
    declared === PLUGIN_APPEARANCE_DECLARATION_PATH
      ? await readAndValidate(root)
      : invalidPluginAppearanceDeclaration();
  const diagnostics = validation.diagnostics.map(
    (diagnostic): PluginReaderDiagnostic => ({
      code: diagnostic.code,
      capability: 'APPEARANCE',
      name: diagnostic.name,
    }),
  );
  const contribution = validation.contribution;
  if (!contribution) return { diagnostics };
  return hasPluginAppearanceItems(contribution)
    ? { appearance: contribution, declarationValid: true, diagnostics }
    : { declarationValid: true, diagnostics };
}

async function readAndValidate(root: CanonicalPluginRoot): Promise<PluginAppearanceValidation> {
  let value: Record<string, unknown>;
  try {
    ({ value } = await readPluginJsonObject(root, PLUGIN_APPEARANCE_DECLARATION_PATH, {
      portable: true,
    }));
  } catch (error) {
    if (error instanceof PluginReaderError || error instanceof PluginPackageContractError) {
      return invalidPluginAppearanceDeclaration();
    }
    throw error;
  }
  return validatePluginAppearanceDeclaration(value, await readAppearanceFileFacts(root, value));
}
