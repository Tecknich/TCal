// The part of a SQLite connection the calendar core uses. The server passes a
// better-sqlite3 database; the iPhone app's standalone mode passes sql.js
// wrapped to look the same (web/src/local/sqlite.ts). Keep this small, and keep
// the core free of Node-only APIs, so both can run it.
export interface Statement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes: number };
}

export interface DB {
  prepare(sql: string): Statement;
  exec(sql: string): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  transaction<F extends (...args: any[]) => any>(fn: F): (...args: any[]) => ReturnType<F>;
}
