/**
 * Pure validation of `appearance/appearance.json` (spec 1.6, 1.7, 2.1, 2.9, 3.1). The caller reads
 * the file and gathers file facts for `listPluginAppearanceReferencedPaths`; this module never
 * touches the filesystem, so the plugin reader and tests share one rule set.
 *
 * An unreadable or malformed declaration drops the whole appearance; one invalid theme, font,
 * wallpaper, page or setting drops only that item; an unknown field (e.g. `iconStyle`, `css`) is dropped
 * and reported while the rest of its item stays. Diagnostics carry names, never values.
 */
import {
  PLUGIN_APPEARANCE_DECLARATION_PATH,
  PLUGIN_APPEARANCE_FONT_EXTENSIONS,
  PLUGIN_APPEARANCE_MAX_FILE_BYTES,
  PLUGIN_APPEARANCE_MAX_PAGE_DIRECTORY_BYTES,
  PLUGIN_APPEARANCE_SCHEMA_VERSION,
  PLUGIN_PAGE_SLOTS,
  PLUGIN_THEME_CODE_TOKENS,
  PLUGIN_THEME_COLOR_TOKENS,
  PLUGIN_THEME_MAX_RADIUS,
  PLUGIN_WALLPAPER_ADJUSTMENT_KEYS,
  PLUGIN_WALLPAPER_IMAGE_EXTENSIONS,
  PLUGIN_WALLPAPER_VIDEO_EXTENSIONS,
  clampPluginWallpaperAdjustment,
  isPluginAppearanceItemId,
  type PluginAppearanceContribution,
  type PluginAppearanceDiagnostic,
  type PluginAppearanceDiagnosticCode,
  type PluginAppearanceFileFacts,
  type PluginAppearanceMode,
  type PluginAppearanceValidation,
  type PluginFontDeclaration,
  type PluginFontFile,
  type PluginFontReference,
  type PluginPageDeclaration,
  type PluginPageSlot,
  type PluginSettingDeclaration,
  type PluginThemeDeclaration,
  type PluginThemeModeDefinition,
  type PluginThemeRecipe,
  type PluginWallpaperAdjustments,
  type PluginWallpaperDeclaration,
} from './plugin-appearance.js';

const COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/u;
// One CSS family name: no quotes, separators or characters that could leave a declaration.
const FAMILY_NAME = /^[^"'\x60;:{}()\\<>,\u0000-\u001f\u007f]{1,128}$/u;
const FONT_WEIGHT = /^(?:normal|bold|[1-9][0-9]{0,2}(?: [1-9][0-9]{0,2})?)$/u;
const MAX_LABEL = 120;
const MAX_DESCRIPTION = 500;
const MAX_TEXT_DEFAULT = 10_000;
const MAX_LIST = 64;
const MAX_FONT_FILES = 16;
const MAX_FAMILIES = 16;
const MAX_SETTING_FILES = 256;
const MAX_PATH_LENGTH = 512;
const MAX_DIAGNOSTICS = 128;

const DECLARATION_FIELDS = new Set([
  '$schema',
  'schemaVersion',
  'themes',
  'fonts',
  'pages',
  'settings',
  'wallpapers',
]);
const THEME_FIELDS = new Set(['id', 'label', 'description', 'preview', 'modes', 'recipe', 'fonts']);
const PREVIEW_FIELDS = new Set(['canvas', 'surface', 'accent', 'text']);
const MODE_FIELDS = new Set(['colors', 'code', 'backdrop']);
const BACKDROP_FIELDS = new Set(['base', 'glowPrimary', 'glowSecondary']);
const RECIPE_FIELDS = new Set(['elevation', 'shape']);
const SHAPE_FIELDS = new Set(['controlRadius', 'surfaceRadius', 'composerRadius', 'messageRadius']);
const THEME_FONT_FIELDS = new Set(['ui', 'code']);
const FONT_FIELDS = new Set(['id', 'family', 'label', 'files', 'fallback']);
const FONT_FILE_FIELDS = new Set(['path', 'weight', 'style']);
const PAGE_FIELDS = new Set(['slot', 'entry', 'label']);
const WALLPAPER_FIELDS = new Set([
  'id',
  'label',
  'description',
  'image',
  'video',
  'poster',
  'defaults',
]);
const WALLPAPER_DEFAULT_FIELDS: ReadonlySet<string> = new Set(PLUGIN_WALLPAPER_ADJUSTMENT_KEYS);
const SETTING_BASE_FIELDS = ['key', 'label', 'description', 'type', 'default'] as const;
const SETTING_TYPE_FIELDS: Readonly<Record<PluginSettingDeclaration['type'], readonly string[]>> = {
  boolean: [],
  select: ['options'],
  multiselect: ['options'],
  number: ['min', 'max'],
  text: [],
  files: ['files'],
};
const MODES: readonly PluginAppearanceMode[] = ['light', 'dark'];
const ELEVATIONS = new Set(['flat', 'soft', 'lifted']);
const COLOR_TOKENS: ReadonlySet<string> = new Set(PLUGIN_THEME_COLOR_TOKENS);
const CODE_TOKENS: ReadonlySet<string> = new Set(PLUGIN_THEME_CODE_TOKENS);
const SLOTS: ReadonlySet<string> = new Set(PLUGIN_PAGE_SLOTS);

type ItemFailureCode = Extract<
  PluginAppearanceDiagnosticCode,
  'APPEARANCE_ITEM_INVALID' | 'APPEARANCE_ITEM_TOO_LARGE'
>;

class ItemFailure extends Error {
  constructor(readonly code: ItemFailureCode) {
    super(code);
  }
}

function invalid(): never {
  throw new ItemFailure('APPEARANCE_ITEM_INVALID');
}

function tooLarge(): never {
  throw new ItemFailure('APPEARANCE_ITEM_TOO_LARGE');
}

/** Package-relative POSIX path that cannot leave the package root. */
export function isPluginAppearancePackagePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_LENGTH) {
    return false;
  }
  if (value.startsWith('/') || value.includes('\\') || value.includes(':')) return false;
  if (/[\u0000-\u001f\u007f]/u.test(value)) return false;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** Directory of a package-relative path; `''` for a file at the package root. */
export function pluginAppearancePageDirectory(entry: string): string {
  const index = entry.lastIndexOf('/');
  return index < 0 ? '' : entry.slice(0, index);
}

/**
 * Every package path the declaration asks about: files whose size the caller reports in
 * `facts.files`, and page directories it sums into `facts.directories`. Only well-formed
 * package-relative paths are listed.
 */
export function listPluginAppearanceReferencedPaths(raw: unknown): {
  readonly files: readonly string[];
  readonly directories: readonly string[];
} {
  const files = new Set<string>();
  const directories = new Set<string>();
  if (!isRecord(raw)) return { files: [], directories: [] };
  for (const font of recordsOf(raw.fonts)) {
    for (const file of recordsOf(font.files)) {
      if (isPluginAppearancePackagePath(file.path)) files.add(file.path);
    }
  }
  for (const page of recordsOf(raw.pages)) {
    if (!isPluginAppearancePackagePath(page.entry)) continue;
    files.add(page.entry);
    const directory = pluginAppearancePageDirectory(page.entry);
    if (directory) directories.add(directory);
  }
  for (const wallpaper of recordsOf(raw.wallpapers)) {
    for (const field of ['image', 'video', 'poster'] as const) {
      const file = wallpaper[field];
      if (isPluginAppearancePackagePath(file)) files.add(file);
    }
  }
  for (const setting of recordsOf(raw.settings)) {
    if (setting.type !== 'files' || !Array.isArray(setting.files)) continue;
    for (const file of setting.files) {
      if (isPluginAppearancePackagePath(file)) files.add(file);
    }
  }
  return { files: [...files], directories: [...directories] };
}

/** The result for a declaration that could not be read or parsed. */
export function invalidPluginAppearanceDeclaration(): PluginAppearanceValidation {
  return {
    contribution: undefined,
    diagnostics: [
      { code: 'APPEARANCE_DECLARATION_INVALID', name: PLUGIN_APPEARANCE_DECLARATION_PATH },
    ],
  };
}

export function validatePluginAppearanceDeclaration(
  raw: unknown,
  facts: PluginAppearanceFileFacts,
): PluginAppearanceValidation {
  if (!isRecord(raw) || raw.schemaVersion !== PLUGIN_APPEARANCE_SCHEMA_VERSION) {
    return invalidPluginAppearanceDeclaration();
  }
  if (raw.$schema !== undefined && typeof raw.$schema !== 'string') {
    return invalidPluginAppearanceDeclaration();
  }
  const lists = {
    themes: raw.themes,
    fonts: raw.fonts,
    pages: raw.pages,
    settings: raw.settings,
    wallpapers: raw.wallpapers,
  };
  if (
    Object.values(lists).some(
      (list) => list !== undefined && (!Array.isArray(list) || list.length > MAX_LIST),
    )
  ) {
    return invalidPluginAppearanceDeclaration();
  }
  const sink = new DiagnosticSink();
  for (const field of Object.keys(raw)) {
    if (!DECLARATION_FIELDS.has(field)) sink.push('APPEARANCE_FIELD_IGNORED', field);
  }
  const fonts = validateItems(asArray(lists.fonts), 'fonts', sink, (item, ignored) =>
    readFont(item, facts, ignored),
  );
  const fontIds = new Set(fonts.map((font) => font.id));
  const themes = validateItems(asArray(lists.themes), 'themes', sink, (item, ignored) =>
    readTheme(item, fontIds, ignored),
  );
  const pages = validateItems(asArray(lists.pages), 'pages', sink, (item, ignored) =>
    readPage(item, facts, ignored),
  );
  const settings = validateItems(asArray(lists.settings), 'settings', sink, (item, ignored) =>
    readSetting(item, facts, ignored),
  );
  const wallpapers = validateItems(asArray(lists.wallpapers), 'wallpapers', sink, (item, ignored) =>
    readWallpaper(item, facts, ignored),
  );
  return {
    contribution: { themes, fonts, pages, settings, wallpapers },
    diagnostics: sink.diagnostics,
  };
}

class DiagnosticSink {
  readonly diagnostics: PluginAppearanceDiagnostic[] = [];
  private truncated = false;
  push(code: PluginAppearanceDiagnosticCode, name: string): void {
    if (this.diagnostics.length < MAX_DIAGNOSTICS) {
      this.diagnostics.push({ code, name });
    } else if (!this.truncated) {
      this.truncated = true;
      this.diagnostics.push({
        code: 'APPEARANCE_DIAGNOSTICS_TRUNCATED',
        name: PLUGIN_APPEARANCE_DECLARATION_PATH,
      });
    }
  }
}

type ItemKind = 'themes' | 'fonts' | 'pages' | 'settings' | 'wallpapers';

/** Field paths (relative to the item) of unknown fields dropped while reading one item. */
type IgnoredFields = string[];

function validateItems<T>(
  items: readonly unknown[],
  kind: ItemKind,
  sink: DiagnosticSink,
  read: (item: Record<string, unknown>, ignored: IgnoredFields) => T,
): T[] {
  const accepted: T[] = [];
  const seen = new Set<string>();
  items.forEach((item, index) => {
    const identity = itemIdentity(kind, item);
    const name = identity ? `${kind}/${identity}` : `${kind}/#${index}`;
    const ignored: IgnoredFields = [];
    try {
      if (!isRecord(item) || !identity || seen.has(identity)) invalid();
      const value = read(item, ignored);
      seen.add(identity);
      accepted.push(value);
      for (const field of ignored) sink.push('APPEARANCE_FIELD_IGNORED', `${name}/${field}`);
    } catch (error) {
      if (!(error instanceof ItemFailure)) throw error;
      sink.push(error.code, name);
    }
  });
  return accepted;
}

/** The id, slot or key that names an item; undefined when it is missing or malformed. */
function itemIdentity(kind: ItemKind, item: unknown): string | undefined {
  if (!isRecord(item)) return undefined;
  const value = kind === 'pages' ? item.slot : kind === 'settings' ? item.key : item.id;
  if (typeof value !== 'string') return undefined;
  if (kind === 'pages') return SLOTS.has(value) ? value : undefined;
  return isPluginAppearanceItemId(value) ? value : undefined;
}

function readTheme(
  item: Record<string, unknown>,
  fontIds: ReadonlySet<string>,
  ignored: IgnoredFields,
): PluginThemeDeclaration {
  const fields = known(item, THEME_FIELDS, '', ignored);
  const description = optionalText(fields.description, MAX_DESCRIPTION);
  const preview = fields.preview === undefined ? undefined : readPreview(fields.preview, ignored);
  const recipe = fields.recipe === undefined ? undefined : readRecipe(fields.recipe, ignored);
  const fonts =
    fields.fonts === undefined ? undefined : readThemeFonts(fields.fonts, fontIds, ignored);
  return {
    id: item.id as string,
    label: requiredText(fields.label, MAX_LABEL),
    ...(description !== undefined ? { description } : {}),
    ...(preview ? { preview } : {}),
    modes: readModes(fields.modes, ignored),
    ...(recipe ? { recipe } : {}),
    ...(fonts ? { fonts } : {}),
  };
}

function readPreview(value: unknown, ignored: IgnoredFields): PluginThemeDeclaration['preview'] {
  const fields = known(record(value), PREVIEW_FIELDS, 'preview', ignored);
  return {
    canvas: color(fields.canvas),
    surface: color(fields.surface),
    accent: color(fields.accent),
    text: color(fields.text),
  };
}

function readModes(
  value: unknown,
  ignored: IgnoredFields,
): Partial<Record<PluginAppearanceMode, PluginThemeModeDefinition>> {
  const fields = known(record(value), new Set<string>(MODES), 'modes', ignored);
  const modes: Partial<Record<PluginAppearanceMode, PluginThemeModeDefinition>> = {};
  for (const mode of MODES) {
    if (fields[mode] !== undefined) modes[mode] = readMode(fields[mode], `modes/${mode}`, ignored);
  }
  if (Object.keys(modes).length === 0) invalid();
  return modes;
}

function readMode(value: unknown, at: string, ignored: IgnoredFields): PluginThemeModeDefinition {
  const fields = known(record(value), MODE_FIELDS, at, ignored);
  const colors = tokenColors(fields.colors, COLOR_TOKENS);
  const code = fields.code === undefined ? undefined : tokenColors(fields.code, CODE_TOKENS);
  let backdrop: PluginThemeModeDefinition['backdrop'];
  if (fields.backdrop !== undefined) {
    const raw = known(record(fields.backdrop), BACKDROP_FIELDS, `${at}/backdrop`, ignored);
    backdrop = {
      base: color(raw.base),
      glowPrimary: color(raw.glowPrimary),
      glowSecondary: color(raw.glowSecondary),
    };
  }
  return { colors, ...(code ? { code } : {}), ...(backdrop ? { backdrop } : {}) };
}

function tokenColors(value: unknown, tokens: ReadonlySet<string>): Record<string, string> {
  const raw = record(value);
  const colors: Record<string, string> = {};
  for (const [token, tokenColor] of Object.entries(raw)) {
    if (!tokens.has(token)) invalid();
    colors[token] = color(tokenColor);
  }
  return colors;
}

function readRecipe(value: unknown, ignored: IgnoredFields): PluginThemeRecipe {
  const fields = known(record(value), RECIPE_FIELDS, 'recipe', ignored);
  let elevation: PluginThemeRecipe['elevation'];
  if (fields.elevation !== undefined) {
    if (typeof fields.elevation !== 'string' || !ELEVATIONS.has(fields.elevation)) invalid();
    elevation = fields.elevation as PluginThemeRecipe['elevation'];
  }
  let shape: Record<string, number> | undefined;
  if (fields.shape !== undefined) {
    const raw = known(record(fields.shape), SHAPE_FIELDS, 'recipe/shape', ignored);
    shape = {};
    for (const [name, radius] of Object.entries(raw)) {
      if (
        typeof radius !== 'number' ||
        !Number.isFinite(radius) ||
        radius < 0 ||
        radius > PLUGIN_THEME_MAX_RADIUS
      ) {
        invalid();
      }
      shape[name] = radius;
    }
  }
  return { ...(elevation ? { elevation } : {}), ...(shape ? { shape } : {}) };
}

function readThemeFonts(
  value: unknown,
  fontIds: ReadonlySet<string>,
  ignored: IgnoredFields,
): NonNullable<PluginThemeDeclaration['fonts']> {
  const fields = known(record(value), THEME_FONT_FIELDS, 'fonts', ignored);
  const ui = fields.ui === undefined ? undefined : fontReference(fields.ui, fontIds);
  const code = fields.code === undefined ? undefined : fontReference(fields.code, fontIds);
  return { ...(ui ? { ui } : {}), ...(code ? { code } : {}) };
}

function fontReference(value: unknown, fontIds: ReadonlySet<string>): PluginFontReference {
  const raw = record(value);
  const keys = Object.keys(raw);
  if (keys.length !== 1) invalid();
  if (keys[0] === 'font') {
    if (typeof raw.font !== 'string' || !fontIds.has(raw.font)) invalid();
    return { font: raw.font };
  }
  if (keys[0] === 'families') return { families: familyList(raw.families, 1) };
  return invalid();
}

function readFont(
  item: Record<string, unknown>,
  facts: PluginAppearanceFileFacts,
  ignored: IgnoredFields,
): PluginFontDeclaration {
  const fields = known(item, FONT_FIELDS, '', ignored);
  const label = optionalText(fields.label, MAX_LABEL);
  const files =
    fields.files === undefined ? undefined : readFontFiles(fields.files, facts, ignored);
  const fallback = fields.fallback === undefined ? undefined : familyList(fields.fallback, 0);
  return {
    id: item.id as string,
    family: familyName(fields.family),
    ...(label !== undefined ? { label } : {}),
    ...(files ? { files } : {}),
    ...(fallback ? { fallback } : {}),
  };
}

function readFontFiles(
  value: unknown,
  facts: PluginAppearanceFileFacts,
  ignored: IgnoredFields,
): PluginFontFile[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FONT_FILES) invalid();
  return value.map((entry, index) => {
    const fields = known(record(entry), FONT_FILE_FIELDS, `files/#${index}`, ignored);
    const filePath = fields.path;
    if (
      !isPluginAppearancePackagePath(filePath) ||
      !PLUGIN_APPEARANCE_FONT_EXTENSIONS.some((extension) =>
        filePath.toLowerCase().endsWith(extension),
      )
    ) {
      invalid();
    }
    const size = fileSize(facts, filePath);
    if (size === undefined) invalid();
    if (size > PLUGIN_APPEARANCE_MAX_FILE_BYTES) tooLarge();
    let weight: string | undefined;
    if (fields.weight !== undefined) {
      if (typeof fields.weight !== 'string' || !FONT_WEIGHT.test(fields.weight)) invalid();
      weight = fields.weight;
    }
    let style: PluginFontFile['style'];
    if (fields.style !== undefined) {
      if (fields.style !== 'normal' && fields.style !== 'italic') invalid();
      style = fields.style;
    }
    return { path: filePath, ...(weight ? { weight } : {}), ...(style ? { style } : {}) };
  });
}

function readPage(
  item: Record<string, unknown>,
  facts: PluginAppearanceFileFacts,
  ignored: IgnoredFields,
): PluginPageDeclaration {
  const fields = known(item, PAGE_FIELDS, '', ignored);
  const entry = fields.entry;
  if (!isPluginAppearancePackagePath(entry) || !entry.toLowerCase().endsWith('.html')) invalid();
  const directory = pluginAppearancePageDirectory(entry);
  // The page directory is copied to the host cache whole; the package root is never one.
  if (!directory) invalid();
  const entrySize = fileSize(facts, entry);
  const directoryFacts = Object.hasOwn(facts.directories, directory)
    ? facts.directories[directory]
    : undefined;
  if (entrySize === undefined || !directoryFacts) invalid();
  if (
    entrySize > PLUGIN_APPEARANCE_MAX_FILE_BYTES ||
    directoryFacts.largestFileBytes > PLUGIN_APPEARANCE_MAX_FILE_BYTES ||
    directoryFacts.totalBytes > PLUGIN_APPEARANCE_MAX_PAGE_DIRECTORY_BYTES
  ) {
    tooLarge();
  }
  const label = optionalText(fields.label, MAX_LABEL);
  return {
    slot: item.slot as PluginPageSlot,
    entry,
    ...(label !== undefined ? { label } : {}),
  };
}

function readWallpaper(
  item: Record<string, unknown>,
  facts: PluginAppearanceFileFacts,
  ignored: IgnoredFields,
): PluginWallpaperDeclaration {
  const fields = known(item, WALLPAPER_FIELDS, '', ignored);
  const label = requiredText(fields.label, MAX_LABEL);
  const description = optionalText(fields.description, MAX_DESCRIPTION);
  const defaults =
    fields.defaults === undefined ? undefined : readWallpaperDefaults(fields.defaults, ignored);
  // Exactly one of image and video; a video always comes with its poster (spec 2.9).
  if ((fields.image === undefined) === (fields.video === undefined)) invalid();
  const base = {
    id: item.id as string,
    label,
    ...(description !== undefined ? { description } : {}),
  };
  if (fields.image !== undefined) {
    if (fields.poster !== undefined) ignored.push('poster');
    const image = wallpaperFile(fields.image, PLUGIN_WALLPAPER_IMAGE_EXTENSIONS, facts);
    return { ...base, image, ...(defaults ? { defaults } : {}) };
  }
  if (fields.poster === undefined) invalid();
  const video = wallpaperFile(fields.video, PLUGIN_WALLPAPER_VIDEO_EXTENSIONS, facts);
  const poster = wallpaperFile(fields.poster, PLUGIN_WALLPAPER_IMAGE_EXTENSIONS, facts);
  return { ...base, video, poster, ...(defaults ? { defaults } : {}) };
}

/** Each default must be a number; values outside the range are clamped into it. */
function readWallpaperDefaults(
  value: unknown,
  ignored: IgnoredFields,
): Partial<PluginWallpaperAdjustments> {
  const fields = known(record(value), WALLPAPER_DEFAULT_FIELDS, 'defaults', ignored);
  const defaults: Partial<Record<keyof PluginWallpaperAdjustments, number>> = {};
  for (const key of PLUGIN_WALLPAPER_ADJUSTMENT_KEYS) {
    if (fields[key] === undefined) continue;
    const clamped = clampPluginWallpaperAdjustment(key, fields[key]);
    if (clamped === undefined) invalid();
    defaults[key] = clamped;
  }
  return defaults;
}

function wallpaperFile(
  value: unknown,
  extensions: readonly string[],
  facts: PluginAppearanceFileFacts,
): string {
  if (
    !isPluginAppearancePackagePath(value) ||
    !extensions.some((extension) => value.toLowerCase().endsWith(extension))
  ) {
    invalid();
  }
  const size = fileSize(facts, value);
  if (size === undefined) invalid();
  if (size > PLUGIN_APPEARANCE_MAX_FILE_BYTES) tooLarge();
  return value;
}

function readSetting(
  item: Record<string, unknown>,
  facts: PluginAppearanceFileFacts,
  ignored: IgnoredFields,
): PluginSettingDeclaration {
  const type = item.type;
  if (typeof type !== 'string' || !Object.hasOwn(SETTING_TYPE_FIELDS, type)) invalid();
  const settingType = type as PluginSettingDeclaration['type'];
  const fields = known(
    item,
    new Set([...SETTING_BASE_FIELDS, ...SETTING_TYPE_FIELDS[settingType]]),
    '',
    ignored,
  );
  const description = optionalText(fields.description, MAX_DESCRIPTION);
  const base = {
    key: item.key as string,
    label: requiredText(fields.label, MAX_LABEL),
    ...(description !== undefined ? { description } : {}),
  };
  const fallback = fields.default;
  switch (settingType) {
    case 'boolean':
      if (fallback !== undefined && typeof fallback !== 'boolean') invalid();
      return { ...base, type: 'boolean', ...(fallback !== undefined ? { default: fallback } : {}) };
    case 'select': {
      const options = settingOptions(fields.options);
      if (fallback !== undefined && !options.some((option) => option.value === fallback)) invalid();
      return {
        ...base,
        type: 'select',
        options,
        ...(fallback !== undefined ? { default: fallback as string } : {}),
      };
    }
    case 'multiselect': {
      const options = settingOptions(fields.options);
      const values =
        fallback === undefined
          ? undefined
          : subsetOf(
              fallback,
              options.map((o) => o.value),
            );
      return { ...base, type: 'multiselect', options, ...(values ? { default: values } : {}) };
    }
    case 'number': {
      const min = optionalNumber(fields.min);
      const max = optionalNumber(fields.max);
      if (min !== undefined && max !== undefined && min > max) invalid();
      if (fallback !== undefined) {
        const value = optionalNumber(fallback);
        if (
          value === undefined ||
          (min !== undefined && value < min) ||
          (max !== undefined && value > max)
        ) {
          invalid();
        }
      }
      return {
        ...base,
        type: 'number',
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(fallback !== undefined ? { default: fallback as number } : {}),
      };
    }
    case 'text':
      if (
        fallback !== undefined &&
        (typeof fallback !== 'string' || fallback.length > MAX_TEXT_DEFAULT)
      ) {
        invalid();
      }
      return {
        ...base,
        type: 'text',
        ...(fallback !== undefined ? { default: fallback as string } : {}),
      };
    case 'files': {
      const files = settingFiles(fields.files, facts);
      const values = fallback === undefined ? undefined : subsetOf(fallback, files);
      return { ...base, type: 'files', files, ...(values ? { default: values } : {}) };
    }
  }
}

function settingOptions(value: unknown): { value: string; label: string }[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LIST) invalid();
  const options = value.map((entry) => {
    const raw = record(entry);
    if (Object.keys(raw).some((key) => key !== 'value' && key !== 'label')) invalid();
    return {
      value: requiredText(raw.value, 200, false),
      label: requiredText(raw.label, MAX_LABEL),
    };
  });
  if (new Set(options.map((option) => option.value)).size !== options.length) invalid();
  return options;
}

function settingFiles(value: unknown, facts: PluginAppearanceFileFacts): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SETTING_FILES) invalid();
  const files = value.map((file) => {
    if (!isPluginAppearancePackagePath(file) || fileSize(facts, file) === undefined) invalid();
    return file;
  });
  if (new Set(files).size !== files.length) invalid();
  return files;
}

function subsetOf(value: unknown, allowed: readonly string[]): string[] {
  if (!Array.isArray(value)) invalid();
  const allowedSet = new Set(allowed);
  if (value.some((item) => typeof item !== 'string' || !allowedSet.has(item))) invalid();
  if (new Set(value).size !== value.length) invalid();
  return value as string[];
}

function familyList(value: unknown, minimum: number): string[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > MAX_FAMILIES) invalid();
  return value.map(familyName);
}

function familyName(value: unknown): string {
  if (typeof value !== 'string') invalid();
  const name = value.trim();
  if (!FAMILY_NAME.test(name)) invalid();
  return name;
}

function fileSize(facts: PluginAppearanceFileFacts, filePath: string): number | undefined {
  if (!Object.hasOwn(facts.files, filePath)) return undefined;
  const size = facts.files[filePath];
  return typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? size : undefined;
}

/** Copies the known fields; each unknown one is recorded under `at` and dropped. */
function known(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  at: string,
  ignored: IgnoredFields,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (allowed.has(key)) fields[key] = field;
    else ignored.push(at ? `${at}/${key}` : key);
  }
  return fields;
}

function color(value: unknown): string {
  if (typeof value !== 'string' || !COLOR.test(value)) invalid();
  return value;
}

function requiredText(value: unknown, max: number, trim = true): string {
  if (typeof value !== 'string') invalid();
  const text = trim ? value.trim() : value;
  if (text.length === 0 || text.length > max) invalid();
  return text;
}

function optionalText(value: unknown, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) invalid();
  return value;
}

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid();
  return value;
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) invalid();
  return value;
}

function recordsOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Whether a validated contribution carries anything the host can use. */
export function hasPluginAppearanceItems(contribution: PluginAppearanceContribution): boolean {
  return (
    contribution.themes.length > 0 ||
    contribution.fonts.length > 0 ||
    contribution.pages.length > 0 ||
    contribution.settings.length > 0 ||
    contribution.wallpapers.length > 0
  );
}
