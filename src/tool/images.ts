import type { Statement } from 'better-sqlite3'
import crypto from 'node:crypto'
import { constants, mkdirSync, statSync } from 'node:fs'

import { copyFile } from 'node:fs/promises'
import { join, resolve as pathResolve } from 'node:path'
import FastGlob from 'fast-glob'
import sharp from 'sharp'
import { chunk } from '../lib/fp.js'
import { PROJECT_ROOT } from '../lib/projectRoot.js'
import { asset } from './assets.js'
import { getHashCacheDb } from './db.js'
import { progress } from './progress.js'
import { tree } from './tree.js'

// ── Hash cache (persistent SQLite, NOT wiped by writeStore) ────────────────

let _cachedGetStmt: Statement<[string, number, number]> | undefined

/** Buffer of pending cache writes — flushed in batches to avoid per-row fsync. */
const _pendingCache: Array<[string, number, number, string]> = []
const HASH_CACHE_BATCH_SIZE = 500

function cachedHashGet(filePath: string, mtime: number, size: number): string | undefined {
  const stmt = (_cachedGetStmt ??= getHashCacheDb().prepare(
    'SELECT hash FROM hash_cache WHERE source_path = ? AND mtime = ? AND size = ?',
  ) as Statement<[string, number, number]>)
  const row = stmt.get(filePath, mtime, size) as { hash: string } | undefined
  return row?.hash
}

function cachedHashSet(filePath: string, mtime: number, size: number, hash: string): void {
  _pendingCache.push([filePath, mtime, size, hash])
  if (_pendingCache.length >= HASH_CACHE_BATCH_SIZE)
    flushHashCache()
}

/** Flush buffered cache entries in a single transaction (one fsync per batch). */
export function flushHashCache(): void {
  if (!_pendingCache.length)
    return
  const batch = _pendingCache.splice(0)
  const db = getHashCacheDb()
  db.transaction(() => {
    const stmt = db.prepare(
      'INSERT OR REPLACE INTO hash_cache (source_path, mtime, size, hash) VALUES (?, ?, ?, ?)',
    )
    for (const [fp, mt, sz, h] of batch)
      stmt.run(fp, mt, sz, h)
  })()
}

export async function getHash(filePath: string): Promise<string> {
  // Fast path: check the persistent SQLite cache by source-file identity + mtime + size.
  try {
    const stats = statSync(filePath, { throwIfNoEntry: false })
    if (stats) {
      const cached = cachedHashGet(filePath, stats.mtimeMs, stats.size)
      if (cached)
        return cached
    }
  }
  catch {
    // stat failed — fall through to the real computation
  }

  const hash = await new Promise<string>((resolve, reject) => {
    sharp(filePath)
      .resize(16, 16)
      .toBuffer()
      .then((data) => {
        resolve(crypto.createHash('md5').update(data).digest('hex'))
      })
      .catch(reject)
  })

  // Populate cache so subsequent runs are fast.
  try {
    const stats = statSync(filePath, { throwIfNoEntry: false })
    if (stats)
      cachedHashSet(filePath, stats.mtimeMs, stats.size, hash)
  }
  catch {
    // cache write failure is non-fatal
  }

  return hash
}

let oldPathHash: { [newImgPath: string]: string } | undefined

export async function initOld(log: (current: number, total: number, skipped: number) => void) {
  oldPathHash = {}

  const allEntries = Object.entries(asset.images)
  const allImages = new Set(FastGlob.sync('i/*/*.png', { cwd: PROJECT_ROOT }))
  let skipped = 0
  let i = 0

  for (const [hash, img] of allEntries) {
    if (allImages.has(`i/${img}.png`)) {
      oldPathHash[img] = hash
    }
    else {
      delete asset.images[hash]
      skipped++
    }
    if (++i % 1000 === 0)
      log(i, allEntries.length, skipped)
  }

  log(allEntries.length, allEntries.length, skipped)
}

/**
 * Trim unuseful information from image path
 * @param imgPath path in format `i\minecraft\dirt.png`
 * @returns `minecraft/dirt`
 */
function trimImgPath(imgPath: string) {
  return imgPath
    .replace(/\\/g, '/') // replace path slash
    .replace(/^i\//, '') // remove folder
    .replace(/\.png$/, '') // remove ext
}

/**
 * Grab image from other folder and append it to repo
 * @returns `true` if copied, `false` if skipped - already have same image
 */
export async function appendImage(
  imgPath: string,
  newImgPath?: string,
  base?: Base,
): Promise<{ isAdded?: true, imgHash: string }> {
  // Use already stored hash if item persists
  if (oldPathHash && newImgPath) {
    const oldHash = base
      ? tree.get(base.source, base.entry, base.meta, base.nbtHash)
      : oldPathHash[trimImgPath(newImgPath)]
    if (oldHash)
      return { imgHash: oldHash }
  }

  const imgHash = await getHash(imgPath)

  if (asset.images[imgHash])
    return { imgHash } // Already have this image

  // Write new hash into map
  asset.images[imgHash] = trimImgPath(newImgPath ?? imgPath)

  // Nothing to copy
  if (newImgPath === undefined)
    return { imgHash }

  try {
    await copyFile(
      imgPath,
      pathResolve(PROJECT_ROOT, newImgPath),
      oldPathHash ? constants.COPYFILE_EXCL : undefined,
    )
  }
  catch {
    // Copy failed (e.g. destination already exists with COPYFILE_EXCL) —
    // the hash is recorded but the file was not newly added
    return { imgHash }
  }

  return { imgHash, isAdded: true }
}

type Base = Omit<Parameters<typeof tree.add>[0], 'imgHash'>

export type ImageBase = {
  /** Absolute or relative path to CWD for source image */
  filePath: string

  /** Name of current image file, `actuallyadditions__battery_bauble__0.png` */
  fileName: string

  /** Is skip substring */
  skipSubstr?: boolean
} & Base

export async function grabImages<T>(
  arr: T[],
  getBase: (icon: T) => ImageBase,
  onAdd: (isAdded: boolean, wholeLength: number, base: ImageBase) => void,
  opts: { log?: (...args: any[]) => void, label?: string } = {},
) {
  const existedDirs = new Set(FastGlob.sync('i/*', { onlyDirectories: true, cwd: PROJECT_ROOT }))

  const bar = opts.log ? progress(opts.log, arr.length, { label: opts.label ?? 'Grabbing icons' }) : undefined
  let copied = 0
  let skipped = 0

  for (const group of chunk(arr, 1000)) {
    await Promise.all(
      group.map((icon) => {
        const base = getBase(icon)

        const dest = `i/${base.source}`
        if (!existedDirs.has(dest)) {
          mkdirSync(pathResolve(PROJECT_ROOT, dest))
          existedDirs.add(dest)
        }

        const newFileName = base.skipSubstr
          ? base.fileName
          : base.fileName.substring(base.source.length + 2)

        const p = appendImage(base.filePath, join(dest, newFileName), base)
        p.then((res) => {
          tree.add({ ...base, imgHash: res.imgHash })
          onAdd(!!res.isAdded, arr.length, base)
          if (res.isAdded)
            copied++
          else
            skipped++
          bar?.tick(1, { copied, skipped })
        })
        return p
      }),
    )
  }

  bar?.done({ copied, skipped })
  flushHashCache()
}
