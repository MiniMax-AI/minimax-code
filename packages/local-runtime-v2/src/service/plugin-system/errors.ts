export interface PluginSystemErrorOptions extends ErrorOptions {
  readonly reasonCode?: string;
  readonly normalizedSource?: string;
}

export class PluginSystemError extends Error {
  declare readonly reasonCode?: string;
  declare readonly normalizedSource?: string;

  constructor(
    readonly code: string,
    message: string,
    options?: PluginSystemErrorOptions,
  ) {
    super(message, options);
    this.name = 'PluginSystemError';
    if (options?.reasonCode !== undefined) this.reasonCode = options.reasonCode;
    if (options?.normalizedSource !== undefined) this.normalizedSource = options.normalizedSource;
  }
}
