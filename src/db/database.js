import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Initialise et configure une connexion SQLite (`node:sqlite` natif Node.js v22.5+)
 * avec création automatique des tables `listings` et `price_history`.
 *
 * @param {string} [dbFilePath] - Chemin du fichier SQLite (ou `:memory:` pour les tests).
 * @returns {DatabaseSync} Instance SQLite prête à l'emploi.
 */
export function openDatabase(dbFilePath) {
  const resolvedPath =
    dbFilePath || process.env.SQLITE_DB_PATH || './data/bmw-g23-watcher.sqlite';

  if (resolvedPath !== ':memory:') {
    const fullPath = path.resolve(process.cwd(), resolvedPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const db = new DatabaseSync(fullPath);
    initializeSchema(db);
    return db;
  }

  const db = new DatabaseSync(':memory:');
  initializeSchema(db);
  return db;
}

/**
 * Applique les pragmas de performance/intégrité et crée le schéma idempotent.
 *
 * @param {DatabaseSync} db - Instance SQLite.
 */
export function initializeSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS listings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      external_id TEXT NOT NULL,
      url TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      price INTEGER NOT NULL,
      initial_price INTEGER NOT NULL,
      mileage INTEGER,
      first_registration TEXT NOT NULL,
      engine TEXT,
      color TEXT,
      score REAL NOT NULL DEFAULT 0,
      matched_options TEXT NOT NULL DEFAULT '{}',
      published_at TEXT,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      raw_json TEXT NOT NULL,
      UNIQUE(source, external_id)
    );

    CREATE INDEX IF NOT EXISTS idx_listings_source_external
      ON listings(source, external_id);

    CREATE INDEX IF NOT EXISTS idx_listings_price
      ON listings(price);

    CREATE INDEX IF NOT EXISTS idx_listings_first_registration
      ON listings(first_registration);

    CREATE TABLE IF NOT EXISTS price_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      listing_id INTEGER NOT NULL,
      price INTEGER NOT NULL,
      recorded_at TEXT NOT NULL,
      FOREIGN KEY (listing_id) REFERENCES listings(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_price_history_listing_id
      ON price_history(listing_id, recorded_at);
  `);
}
