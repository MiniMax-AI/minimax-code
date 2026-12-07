export type HistoryMutationErrorCode =
  | 'boundary-not-found'
  | 'boundary-invalid'
  | 'identity-conflict'
  | 'chain-corrupt'
  | 'revision-conflict';

export class HistoryMutationError extends Error {
  constructor(
    readonly code: HistoryMutationErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'HistoryMutationError';
  }
}

export function boundaryNotFound(boundary: string | undefined): never {
  throw new HistoryMutationError(
    'boundary-not-found',
    `History mutation target not found: ${boundary}`,
  );
}
