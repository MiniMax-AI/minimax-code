import { resolveSqlite3ModuleFile, type AppDb } from '../db/client.js';

export const READONLY_SQLITE_WORKER_SCRIPT = `
const { parentPort, workerData } = require('node:worker_threads');
const Database = require(workerData.sqlite3ModulePath);

const db = new Database(workerData.databasePath, {
  readonly: true,
  fileMustExist: true,
});
db.exec('PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16384; PRAGMA query_only = ON;');

const stmtCache = new Map();
function getStmt(sql) {
  let s = stmtCache.get(sql);
  if (!s) {
    if (stmtCache.size >= 64) {
      const oldest = stmtCache.keys().next().value;
      if (oldest !== undefined) stmtCache.delete(oldest);
    }
    s = db.prepare(sql);
    stmtCache.set(sql, s);
  }
  return s;
}

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'close') {
    try { db.close(); } catch {}
    process.exit(0);
    return;
  }
  if (msg.type === 'batch') {
    try {
      const results = msg.statements.map((item) => {
        const stmt = getStmt(item.sql);
        const params = Array.isArray(item.params) ? item.params : [];
        return item.mode === 'get' ? stmt.get(...params) : stmt.all(...params);
      });
      parentPort.postMessage({ id: msg.id, ok: true, results });
    } catch (err) {
      parentPort.postMessage({
        id: msg.id,
        ok: false,\n        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
});
`;

export function resolveBetterSqlite3Path(
  overrideModulePath?: string,
  db?: AppDb,
): string | undefined {
  return resolveSqlite3ModuleFile(overrideModulePath, db);
}
