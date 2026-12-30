/**
 * `NOT_FOUND`: no available Mini App has this id. `LIMIT_REACHED`: turning this switch on would
 * put more available Mini Apps on than the device allows.
 */
export class MiniAppAutostartError extends Error {
  constructor(
    readonly code: 'NOT_FOUND' | 'LIMIT_REACHED',
    message: string,
  ) {
    super(message);
    this.name = 'MiniAppAutostartError';
  }
}

/** What the service needs from the plugin system and Mini App memory; assembled by the caller. */
export interface MiniAppAutostartPorts {
  /** Plugin ids of the enabled plugins that currently provide a Mini App. */
  listAvailableIds(): Promise<readonly string[]>;
  /** How many Mini Apps this device runs at once; the switch count shares the same cap. */
  capacityLimit(): number;
  /** Deployment and signed-in account; undefined during auth bootstrap or after logout. */
  accountScope(): string | undefined;
}
