export type DataDirInput = string | (() => string);

export type DatabaseConstructor = new (
  filename?: string | Buffer,
  options?: Record<string, unknown>,
) => DatabaseLike;

export interface DatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): StatementLike;
  close(): void;
  transaction?<T>(fn: () => T): DatabaseTransaction<T>;
}

interface DatabaseTransaction<T> {
  (): T;
  immediate(): T;
}

interface StatementLike {
  get(...args: unknown[]): unknown;
  all(...args: unknown[]): unknown[];
  run(...args: unknown[]): unknown;
}

export interface Migration {
  version: number;
  sql: string;
}
