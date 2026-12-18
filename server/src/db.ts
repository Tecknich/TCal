import Database from "better-sqlite3";

export type DB = Database.Database;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE calendars (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    color       TEXT NOT NULL,
    visible     INTEGER NOT NULL DEFAULT 1,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    deleted_at  TEXT
  );

  CREATE TABLE events (
    id              TEXT PRIMARY KEY,
    ical_uid        TEXT NOT NULL,
    calendar_id     TEXT NOT NULL REFERENCES calendars(id),
    title           TEXT NOT NULL,
    location        TEXT NOT NULL DEFAULT '',
    notes           TEXT NOT NULL DEFAULT '',
    start           TEXT NOT NULL,
    end             TEXT NOT NULL,
    all_day         INTEGER NOT NULL DEFAULT 0,
    timezone        TEXT NOT NULL,
    rrule           TEXT,
    reminders       TEXT NOT NULL DEFAULT '[]',
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    deleted_at      TEXT,
    last_changed_by TEXT NOT NULL
  );
  CREATE INDEX events_calendar ON events(calendar_id);
  CREATE INDEX events_uid ON events(ical_uid);
  CREATE INDEX events_start ON events(start);

  CREATE TABLE event_overrides (
    id              TEXT PRIMARY KEY,
    event_id        TEXT NOT NULL REFERENCES events(id),
    original_start  TEXT NOT NULL,
    cancelled       INTEGER NOT NULL DEFAULT 0,
    title           TEXT,
    location        TEXT,
    notes           TEXT,
    start           TEXT,
    end             TEXT,
    reminders       TEXT,
    UNIQUE (event_id, original_start)
  );

  CREATE TABLE birthdays (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    month           INTEGER NOT NULL,
    day             INTEGER NOT NULL,
    year            INTEGER,
    notes           TEXT NOT NULL DEFAULT '',
    reminder        TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    deleted_at      TEXT,
    last_changed_by TEXT NOT NULL
  );

  CREATE TABLE api_tokens (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    token_hash    TEXT NOT NULL UNIQUE,
    scope         TEXT NOT NULL CHECK (scope IN ('read', 'read-write')),
    kind          TEXT NOT NULL CHECK (kind IN ('api', 'device')),
    created_at    TEXT NOT NULL,
    last_used_at  TEXT,
    revoked_at    TEXT
  );

  CREATE TABLE sessions (
    id            TEXT PRIMARY KEY,
    token_hash    TEXT NOT NULL UNIQUE,
    created_at    TEXT NOT NULL,
    expires_at    TEXT NOT NULL
  );

  CREATE TABLE audit_log (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    change_id   TEXT NOT NULL,
    time        TEXT NOT NULL,
    client      TEXT NOT NULL,
    action      TEXT NOT NULL,
    entity      TEXT NOT NULL,
    entity_id   TEXT NOT NULL,
    ref_id      TEXT NOT NULL,
    before      TEXT,
    after       TEXT
  );
  CREATE INDEX audit_change ON audit_log(change_id);
  `,
  `
  CREATE TABLE passkeys (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    public_key    BLOB NOT NULL,
    counter       INTEGER NOT NULL DEFAULT 0,
    transports    TEXT NOT NULL DEFAULT '[]',
    created_at    TEXT NOT NULL,
    last_used_at  TEXT
  );

  CREATE TABLE recovery_codes (
    id          TEXT PRIMARY KEY,
    code_hash   TEXT NOT NULL UNIQUE,
    used_at     TEXT
  );
  `,
  `
  CREATE TABLE oauth_clients (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    created_at    TEXT NOT NULL
  );
  `,
];

export function openDb(path: string): DB {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  migrate(db);
  return db;
}

function migrate(db: DB) {
  const version = db.pragma("user_version", { simple: true }) as number;
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
