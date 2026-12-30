const dataDirByDb = new WeakMap<object, string>();
const databasePathByDb = new WeakMap<object, string>();

export function registerDataDirForAppDb(db: object, dataDir: string): void {
  dataDirByDb.set(db, dataDir);
}

export function resolveDataDirForAppDb(db: object): string | undefined {
  return dataDirByDb.get(db);
}

export function registerDatabasePathForAppDb(db: object, databasePath: string): void {
  databasePathByDb.set(db, databasePath);
}

export function resolveDatabasePathForAppDb(db: object): string | undefined {
  return databasePathByDb.get(db);
}
