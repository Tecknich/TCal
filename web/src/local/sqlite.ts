// sql.js (SQLite compiled to WebAssembly) wrapped to look like the part of
// better-sqlite3 the calendar core uses (server/src/core/sql.ts). The whole
// database lives in memory and is saved to IndexedDB after changes.
import type { BindParams, Database, SqlValue } from "sql.js";
import type { DB, Statement } from "../../../server/src/core/sql";

const value = (p: unknown): SqlValue => (p === undefined ? null : typeof p === "boolean" ? (p ? 1 : 0) : (p as SqlValue));

/** better-sqlite3 takes positional values, or one object for @named parameters. */
const norm = (params: unknown[]): BindParams => {
  const [first] = params;
  if (params.length === 1 && first !== null && typeof first === "object" && !(first instanceof Uint8Array)) {
    return Object.fromEntries(Object.entries(first).map(([k, v]) => [`@${k}`, value(v)]));
  }
  return params.map(value);
};

export function wrap(db: Database, onWrite: () => void): DB {
  let depth = 0;
  const prepare = (sql: string): Statement => ({
    get(...params) {
      const st = db.prepare(sql);
      try {
        st.bind(norm(params));
        return st.step() ? st.getAsObject() : undefined;
      } finally {
        st.free();
      }
    },
    all(...params) {
      const st = db.prepare(sql);
      const rows: unknown[] = [];
      try {
        st.bind(norm(params));
        while (st.step()) rows.push(st.getAsObject());
      } finally {
        st.free();
      }
      return rows;
    },
    run(...params) {
      db.run(sql, norm(params));
      const changes = db.getRowsModified();
      if (depth === 0) onWrite();
      return { changes };
    },
  });
  return {
    prepare,
    exec(sql: string) {
      db.exec(sql);
      if (depth === 0) onWrite();
    },
    // Savepoints nest like better-sqlite3's transactions.
    transaction(fn) {
      return (...args) => {
        const name = `tx${depth}`;
        db.exec(`SAVEPOINT ${name}`);
        depth++;
        try {
          const r = fn(...args);
          depth--;
          db.exec(`RELEASE ${name}`);
          if (depth === 0) onWrite();
          return r;
        } catch (e) {
          depth--;
          db.exec(`ROLLBACK TO ${name}`);
          db.exec(`RELEASE ${name}`);
          throw e;
        }
      };
    },
  };
}
