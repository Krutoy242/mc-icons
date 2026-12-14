import type { Database as Db } from 'better-sqlite3'
import type { Tree } from './types.js'
import crypto from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

/** Canonical asset database, sibling of the compiled `build/` dir. */
export const DB_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../assets/assets.db',
)

/**
 * Machine-local hash cache (dotfile — not committed, not shipped).
 * Lives alongside the shipped DB but is its own SQLite file so absolute
 * machine-local paths never leak into the public artifact.
 */
export const HASH_CACHE_DB_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../assets/.hash_cache.db',
)

/**
 * In-memory shape of the whole asset store — the same objects the codebase
 * used to read out of the JSON files.
 */
export interface StoreData {
  images: { [imgHash: string]: string }
  items: Tree<string>
  nbt: { [nbtHash: string]: string }
  mods: { [modId: string]: string }
  modpacks: { [shorthand: string]: string[] }
  names: { [name: string]: string[] }
}

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS images   (hash TEXT PRIMARY KEY, path TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS items    (source TEXT, entry TEXT, meta TEXT, nbtkey TEXT, imghash TEXT);
  CREATE TABLE IF NOT EXISTS nbt      (hash TEXT PRIMARY KEY, snbt TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mods     (id TEXT PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS modpacks (shorthand TEXT, source TEXT);
  CREATE TABLE IF NOT EXISTS names    (name TEXT, id TEXT);
  CREATE INDEX IF NOT EXISTS idx_items_se ON items (source, entry);
  CREATE INDEX IF NOT EXISTS idx_nbt_snbt ON nbt (snbt);
  CREATE INDEX IF NOT EXISTS idx_names_name ON names (name COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_names_id ON names (id);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`

// ──────────────────────────────────────────────────────────────────────────
// Connections
// ──────────────────────────────────────────────────────────────────────────

let readDb: Db | undefined
let writeDb: Db | undefined

/** Read-only connection used by the shipped `getIcon` point-lookups. */
export function getReadDb(): Db {
  return (readDb ??= new Database(DB_PATH, { readonly: true, fileMustExist: true }))
}

/** Writable connection used by `saveAssets` / migration. */
export function getWriteDb(): Db {
  if (!writeDb) {
    writeDb = new Database(DB_PATH)
    // Single-file journal so the shipped DB is one artifact (no WAL sidecars)
    writeDb.pragma('journal_mode = DELETE')
    writeDb.exec(SCHEMA)
  }
  return writeDb
}

// ─── Hash cache (machine-local, separate SQLite file) ─────────────────────

let hashCacheDb: Db | undefined

/** Writable connection for the private build-time hash cache. */
export function getHashCacheDb(): Db {
  if (!hashCacheDb) {
    hashCacheDb = new Database(HASH_CACHE_DB_PATH)
    hashCacheDb.pragma('journal_mode = DELETE')
    hashCacheDb.exec(`
      CREATE TABLE IF NOT EXISTS hash_cache (
        source_path TEXT PRIMARY KEY,
        mtime      REAL    NOT NULL,
        size       INTEGER NOT NULL,
        hash       TEXT    NOT NULL
      );
    `)
  }
  return hashCacheDb
}

// ──────────────────────────────────────────────────────────────────────────
// Point lookups for getIcon (production path)
// ──────────────────────────────────────────────────────────────────────────

function buildStmts(db: Db) {
  return {
    itemsByEntry: db.prepare<[string, string]>('SELECT meta, nbtkey, imghash FROM items WHERE source = ? AND entry = ? ORDER BY rowid'),
    imagePath: db.prepare<[string]>('SELECT path FROM images WHERE hash = ?'),
    nbtHash: db.prepare<[string]>('SELECT hash FROM nbt WHERE snbt = ?'),
    namesByName: db.prepare<[string]>('SELECT name, id FROM names WHERE name = ? COLLATE NOCASE ORDER BY rowid'),
    nameById: db.prepare<[string]>('SELECT name FROM names WHERE id = ? ORDER BY rowid'),
  }
}
let stmts: ReturnType<typeof buildStmts> | undefined
function getStmts() {
  return (stmts ??= buildStmts(getReadDb()))
}

/**
 * All rows for one `source:entry`, grouped back into the nested
 * `{ meta: { nbtkey: imgHash } }` shape `getIcon` expects, or `undefined`
 * when the item is unknown.
 */
export function dbDefinition(source: string, entry: string): { [meta: string]: { [nbt: string]: string } } | undefined {
  const rows = getStmts().itemsByEntry.all(source, entry) as { meta: string, nbtkey: string, imghash: string }[]
  if (!rows.length)
    return undefined
  const def: { [meta: string]: { [nbt: string]: string } } = {}
  for (const { meta, nbtkey, imghash } of rows)
    ((def[meta] ??= {}))[nbtkey] = imghash
  return def
}

export function dbImagePath(hash: string): string | undefined {
  return (getStmts().imagePath.get(hash) as { path: string } | undefined)?.path
}

export function dbNbtHash(sNbt: string): string | undefined {
  return (getStmts().nbtHash.get(sNbt) as { hash: string } | undefined)?.hash
}

/**
 * Every `names` row whose name matches case-insensitively, in insertion order.
 *
 * This is the whole point of the lookup-first read path: answering "what could
 * `[Scanner]` mean" costs one indexed query instead of materializing all 30k
 * dictionary entries (~650ms).
 */
export function dbNamesByName(name: string): { name: string, id: string }[] {
  return getStmts().namesByName.all(name) as { name: string, id: string }[]
}

/** Display name of an exact id, or `undefined` when the id is not stored verbatim. */
export function dbNameById(id: string): string | undefined {
  return (getStmts().nameById.get(id) as { name: string } | undefined)?.name
}

// ──────────────────────────────────────────────────────────────────────────
// Bulk load / save (preparse + full-object consumers)
// ──────────────────────────────────────────────────────────────────────────

type StoreKey = keyof StoreData

/**
 * Total number of rows `writeStore` will insert for the tables present in
 * `data` — the leaf count across every nested map. Used to size a progress bar
 * before the (synchronous) write transaction starts.
 */
export function countStoreRows(data: Partial<StoreData>): number {
  let n = 0
  if (data.images)
    n += Object.keys(data.images).length
  if (data.nbt)
    n += Object.keys(data.nbt).length
  if (data.mods)
    n += Object.keys(data.mods).length
  if (data.modpacks) {
    for (const sources of Object.values(data.modpacks))
      n += sources.length
  }
  if (data.names) {
    for (const ids of Object.values(data.names))
      n += ids.length
  }
  if (data.items) {
    for (const entries of Object.values(data.items)) {
      for (const metas of Object.values(entries)) {
        for (const nbts of Object.values(metas))
          n += Object.keys(nbts).length
      }
    }
  }
  return n
}

/** Rebuild a single asset's in-memory object from the database. */
export function loadFromDb<K extends StoreKey>(key: K): StoreData[K] {
  const db = getReadDb()
  switch (key) {
    case 'images': {
      const out: StoreData['images'] = {}
      for (const r of db.prepare('SELECT hash, path FROM images').iterate() as Iterable<{ hash: string, path: string }>)
        out[r.hash] = r.path
      return out as StoreData[K]
    }
    case 'nbt': {
      const out: StoreData['nbt'] = {}
      for (const r of db.prepare('SELECT hash, snbt FROM nbt').iterate() as Iterable<{ hash: string, snbt: string }>)
        out[r.hash] = r.snbt
      return out as StoreData[K]
    }
    case 'mods': {
      const out: StoreData['mods'] = {}
      for (const r of db.prepare('SELECT id, name FROM mods').iterate() as Iterable<{ id: string, name: string }>)
        out[r.id] = r.name
      return out as StoreData[K]
    }
    case 'modpacks': {
      const out: StoreData['modpacks'] = {}
      for (const r of db.prepare('SELECT shorthand, source FROM modpacks ORDER BY rowid').iterate() as Iterable<{ shorthand: string, source: string }>)
        (out[r.shorthand] ??= []).push(r.source)
      return out as StoreData[K]
    }
    case 'names': {
      const out: StoreData['names'] = {}
      for (const r of db.prepare('SELECT name, id FROM names ORDER BY rowid').iterate() as Iterable<{ name: string, id: string }>)
        (out[r.name] ??= []).push(r.id)
      return out as StoreData[K]
    }
    case 'items':
    default: {
      const out: Tree<string> = {}
      for (const r of db.prepare('SELECT source, entry, meta, nbtkey, imghash FROM items ORDER BY rowid').iterate() as Iterable<{ source: string, entry: string, meta: string, nbtkey: string, imghash: string }>)
        ((((out[r.source] ??= {})[r.entry] ??= {})[r.meta] ??= {}))[r.nbtkey] = r.imghash
      return out as StoreData[K]
    }
  }
}

/**
 * Replace the entire database contents with the given in-memory store.
 *
 * `onProgress`, when given, is called with the running count of inserted rows
 * roughly every {@link PROGRESS_EVERY} rows (never once per row — that would
 * throttle the write). Callers can size a bar with {@link countStoreRows}.
 */
export function writeStore(
  data: Partial<StoreData>,
  onProgress?: (rows: number) => void,
): void {
  const db = getWriteDb()

  let rows = 0
  const PROGRESS_EVERY = 1000
  const bump = onProgress
    ? () => {
        if (++rows % PROGRESS_EVERY === 0)
          onProgress(rows)
      }
    : () => {}

  const tx = db.transaction(() => {
    if (data.images) {
      db.exec('DELETE FROM images')
      const ins = db.prepare('INSERT INTO images (hash, path) VALUES (?, ?)')
      for (const [hash, path] of Object.entries(data.images)) {
        ins.run(hash, path)
        bump()
      }
    }
    if (data.items) {
      db.exec('DELETE FROM items')
      const ins = db.prepare('INSERT INTO items (source, entry, meta, nbtkey, imghash) VALUES (?, ?, ?, ?, ?)')
      for (const [source, entries] of Object.entries(data.items)) {
        for (const [entry, metas] of Object.entries(entries)) {
          for (const [meta, nbts] of Object.entries(metas)) {
            for (const [nbtkey, imghash] of Object.entries(nbts)) {
              ins.run(source, entry, meta, nbtkey, imghash)
              bump()
            }
          }
        }
      }
    }
    if (data.nbt) {
      db.exec('DELETE FROM nbt')
      const ins = db.prepare('INSERT INTO nbt (hash, snbt) VALUES (?, ?)')
      for (const [hash, snbt] of Object.entries(data.nbt)) {
        ins.run(hash, snbt)
        bump()
      }
    }
    if (data.mods) {
      db.exec('DELETE FROM mods')
      const ins = db.prepare('INSERT INTO mods (id, name) VALUES (?, ?)')
      for (const [id, name] of Object.entries(data.mods)) {
        ins.run(id, name)
        bump()
      }
    }
    if (data.modpacks) {
      db.exec('DELETE FROM modpacks')
      const ins = db.prepare('INSERT INTO modpacks (shorthand, source) VALUES (?, ?)')
      for (const [shorthand, sources] of Object.entries(data.modpacks)) {
        for (const source of sources) {
          ins.run(shorthand, source)
          bump()
        }
      }
    }
    if (data.names) {
      db.exec('DELETE FROM names')
      const ins = db.prepare('INSERT INTO names (name, id) VALUES (?, ?)')
      for (const [name, ids] of Object.entries(data.names)) {
        for (const id of ids) {
          ins.run(name, id)
          bump()
        }
      }
    }
  })
  tx()
  db.exec('VACUUM')

  // Final exact count (covers the sub-PROGRESS_EVERY remainder).
  onProgress?.(rows)
}

// ──────────────────────────────────────────────────────────────────────────
// Store-content digest — cheap "did anything change?" check
// ──────────────────────────────────────────────────────────────────────────

/**
 * Deterministic SHA-256 digest of the logical store content. Every row is
 * serialised in sorted-key order so two stores with identical data produce
 * the same digest regardless of in-memory insertion order.
 */
export function computeStoreDigest(data: Partial<StoreData>): string {
  const h = crypto.createHash('sha256')

  function append(...parts: string[]) {
    for (const p of parts) {
      h.update(p)
      h.update('\x00')
    }
  }

  // images — sorted by imgHash
  if (data.images) {
    for (const k of Object.keys(data.images).sort())
      append(k, data.images[k])
  }

  // items — flattened to rows, sorted
  if (data.items) {
    const rows: string[] = []
    for (const [source, entries] of Object.entries(data.items)) {
      for (const [entry, metas] of Object.entries(entries)) {
        for (const [meta, nbts] of Object.entries(metas)) {
          for (const [nbtkey, imghash] of Object.entries(nbts))
            rows.push(`${source}\x01${entry}\x01${meta}\x01${nbtkey}\x01${imghash}`)
        }
      }
    }
    for (const r of rows.sort())
      append(r)
  }

  // nbt — sorted by hash
  if (data.nbt) {
    for (const k of Object.keys(data.nbt).sort())
      append(k, data.nbt[k])
  }

  // mods — sorted by id
  if (data.mods) {
    for (const k of Object.keys(data.mods).sort())
      append(k, data.mods[k])
  }

  // modpacks — sorted by shorthand + source
  if (data.modpacks) {
    const rows: string[] = []
    for (const [shorthand, sources] of Object.entries(data.modpacks)) {
      for (const source of sources.slice().sort())
        rows.push(`${shorthand}\x01${source}`)
    }
    for (const r of rows.sort())
      append(r)
  }

  // names — sorted by name + id
  if (data.names) {
    for (const k of Object.keys(data.names).sort()) {
      append(k)
      for (const id of (data.names[k] as readonly string[]).slice().sort())
        append(id)
    }
  }

  return h.digest('hex')
}

const _digestGet = /* @__PURE__ */ (() => {
  let stmt: ReturnType<Db['prepare']> | undefined
  return () => (stmt ??= getWriteDb().prepare('SELECT value FROM meta WHERE key = ?'))
})()

const _digestSet = /* @__PURE__ */ (() => {
  let stmt: ReturnType<Db['prepare']> | undefined
  return () => (stmt ??= getWriteDb().prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'))
})()

/** Read the previously-stored store digest, or `undefined` if none exists. */
export function readStoreDigest(): string | undefined {
  const row = _digestGet().get('store_digest') as { value: string } | undefined
  return row?.value
}

/** Persist a new store digest so future `saveAssets` can skip if unchanged. */
export function writeStoreDigest(digest: string): void {
  _digestSet().run('store_digest', digest)
}
