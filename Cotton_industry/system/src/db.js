import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const ITEM_CATEGORIES = [
  'Raw cotton',
  'Yarn',
  'Fabric',
  'By-products',
  'Packaging',
  'Spares & consumables',
  'Other',
];

export const COOKBOOK_CATEGORIES = [
  'Blend recipe',
  'Spinning & yarn',
  'Weaving & knitting',
  'Dyeing & finishing',
  'Grading guide',
  'Storage & handling',
  'Safety procedure',
  'Other',
];

export const ROLES = ['viewer', 'staff', 'admin'];

const sqlList = (values) => values.map((v) => `'${v.replace(/'/g, "''")}'`).join(', ');

const SCHEMA_V1 = `
CREATE TABLE users (
  id            INTEGER PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN (${sqlList(ROLES)})),
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE items (
  id            INTEGER PRIMARY KEY,
  sku           TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name          TEXT NOT NULL,
  category      TEXT NOT NULL CHECK (category IN (${sqlList(ITEM_CATEGORIES)})),
  unit          TEXT NOT NULL,
  location      TEXT NOT NULL DEFAULT '',
  reorder_level REAL NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
  unit_cost     REAL CHECK (unit_cost IS NULL OR unit_cost >= 0),
  notes         TEXT NOT NULL DEFAULT '',
  quantity      REAL NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  archived      INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX items_category ON items(category);

-- Every change to stock is a row here. items.quantity is updated in the same transaction.
CREATE TABLE movements (
  id              INTEGER PRIMARY KEY,
  item_id         INTEGER NOT NULL REFERENCES items(id),
  type            TEXT NOT NULL CHECK (type IN ('receipt', 'issue', 'adjustment')),
  quantity_change REAL NOT NULL CHECK (quantity_change <> 0),
  quantity_after  REAL NOT NULL CHECK (quantity_after >= 0),
  lot             TEXT NOT NULL DEFAULT '',
  reference       TEXT NOT NULL DEFAULT '',
  note            TEXT NOT NULL DEFAULT '',
  user_id         INTEGER REFERENCES users(id),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX movements_item ON movements(item_id, id);
CREATE INDEX movements_created ON movements(id);

CREATE TABLE cookbook (
  id             INTEGER PRIMARY KEY,
  title          TEXT NOT NULL,
  category       TEXT NOT NULL CHECK (category IN (${sqlList(COOKBOOK_CATEGORIES)})),
  summary        TEXT NOT NULL DEFAULT '',
  body           TEXT NOT NULL DEFAULT '',
  tags           TEXT NOT NULL DEFAULT '',
  internal_notes TEXT NOT NULL DEFAULT '',
  visibility     TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('public', 'private')),
  created_by     INTEGER REFERENCES users(id),
  updated_by     INTEGER REFERENCES users(id),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX cookbook_visibility ON cookbook(visibility);

CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER,
  username   TEXT NOT NULL DEFAULT '',
  action     TEXT NOT NULL,
  detail     TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
`;

// v2: public catalogue flag for the MCP server, and API keys for private MCP access.
const SCHEMA_V2 = `
ALTER TABLE items ADD COLUMN public_listing INTEGER NOT NULL DEFAULT 0 CHECK (public_listing IN (0, 1));

-- Only a SHA-256 hash of each key is stored. The key itself is shown once, when it is created.
CREATE TABLE api_keys (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL,
  key_prefix    TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  can_see_costs INTEGER NOT NULL DEFAULT 0 CHECK (can_see_costs IN (0, 1)),
  created_by    INTEGER REFERENCES users(id),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  last_used_at  TEXT,
  revoked_at    TEXT
);
`;

// v3: certificates. The document is stored in the database, so backups include it.
const SCHEMA_V3 = `
CREATE TABLE certificates (
  id                 INTEGER PRIMARY KEY,
  title              TEXT NOT NULL,
  issuer             TEXT NOT NULL,
  certificate_number TEXT NOT NULL DEFAULT '',
  valid_until        TEXT CHECK (valid_until IS NULL OR valid_until GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  visibility         TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('public', 'private')),
  mime_type          TEXT NOT NULL CHECK (mime_type IN ('application/pdf', 'image/png', 'image/jpeg')),
  size_bytes         INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256             TEXT NOT NULL,
  data               BLOB NOT NULL,
  created_by         INTEGER REFERENCES users(id),
  updated_by         INTEGER REFERENCES users(id),
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX certificates_visibility ON certificates(visibility);
`;

// v4: per-key item scope. A scoped key reads only the items listed for it. Keys created before
// this version keep reading every item (item_scope = 0), so existing applications are unaffected.
const SCHEMA_V4 = `
ALTER TABLE api_keys ADD COLUMN item_scope INTEGER NOT NULL DEFAULT 0 CHECK (item_scope IN (0, 1));

CREATE TABLE api_key_items (
  key_id  INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  PRIMARY KEY (key_id, item_id)
) WITHOUT ROWID;
`;

export const MIGRATIONS = [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4];

function migrate(db) {
  const current = db.prepare('PRAGMA user_version').get().user_version;
  for (let v = current; v < MIGRATIONS.length; v += 1) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

/** Run fn inside a write transaction. Rolls back if fn throws. */
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function audit(db, user, action, detail = '') {
  db.prepare('INSERT INTO audit_log (user_id, username, action, detail) VALUES (?, ?, ?, ?)').run(
    user?.id ?? null,
    user?.username ?? '',
    action,
    String(detail).slice(0, 500),
  );
}
