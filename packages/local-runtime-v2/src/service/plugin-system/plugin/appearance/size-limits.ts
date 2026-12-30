import { PLUGIN_APPEARANCE_MAX_PACKAGE_BYTES } from '@mavis/shared/plugin-appearance';

import {
  PLUGIN_PACKAGE_V1_LIMITS,
  type PluginPackageSizeLimits,
} from '../package/package-contract.js';

/**
 * Spec 1.7: the package limits of a plugin whose appearance declaration is valid, for every path
 * that scans or digests the package (local directory, official archive, Hook snapshot).
 *
 * The package scan bounds the package as a whole and leaves the single item to the appearance
 * validation: an item over `PLUGIN_APPEARANCE_MAX_FILE_BYTES` is dropped there with a diagnostic
 * (spec 1.6), which only works when the scan has not already rejected the whole package for that
 * file. Both numbers stay finite, so declaring appearance cannot lift the package limits.
 */
export const APPEARANCE_PACKAGE_SIZE_LIMITS: PluginPackageSizeLimits = {
  maxFileBytes: PLUGIN_APPEARANCE_MAX_PACKAGE_BYTES,
  maxTotalBytes: PLUGIN_APPEARANCE_MAX_PACKAGE_BYTES,
};

/**
 * What a STORE archive adds to its content: per entry a local header (30 bytes), a central
 * directory header (46 bytes) and the entry name twice, plus one end record (22 bytes). Sized for
 * the most entries and the longest names the package contract allows (a directory name carries a
 * trailing slash), so the archive of any package within the content budget fits.
 */
const ARCHIVE_RECORDS_MAX_BYTES =
  PLUGIN_PACKAGE_V1_LIMITS.maxArchiveEntries *
    (30 + 46 + 2 * (PLUGIN_PACKAGE_V1_LIMITS.maxPathBytes + 1)) +
  22;

/**
 * An official archive is downloaded and read before its manifest can be, so both are bounded by
 * the appearance content budget plus the archive's own records; `parsePluginArchive` then applies
 * the content limits the package actually gets.
 */
export const APPEARANCE_ARCHIVE_MAX_BYTES =
  PLUGIN_APPEARANCE_MAX_PACKAGE_BYTES + ARCHIVE_RECORDS_MAX_BYTES;
