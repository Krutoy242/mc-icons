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
let runItems: Set<string> | undefined

export function resetOldPathHash(): void {
  oldPathHash = undefined
}

export function beginRun(): void {
  runItems = new Set()
}

export function endRun(): void {
  runItems = undefined
  oldPathHash = undefined
}

function itemKey(base: Base): string {
  return `${base.source}:${base.entry}:${base.meta ?? 0}:${base.nbtHash ?? ''}`
}

function pathPriority(imgPath: string): number {
  if (imgPath.startsWith('placeholder/'))
    return 2
  if (imgPath.startsWith('minecraft/'))
    return 1
  return 0
}

export async function initOld(log: (current: number, total: number, skipped: number) => void, rootDir = PROJECT_ROOT) {
  oldPathHash = {}

  const allEntries = Object.entries(asset.images)
  const allImages = new Set(FastGlob.sync('i/*/*.png', { cwd: rootDir }))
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
function trimImgPath(imgPath: string, rootDir = PROJECT_ROOT) {
  const rootPrefix = `${rootDir.replace(/\\/g, '/').replace(/\/$/, '')}/`
  let normalized = imgPath.replace(/\\/g, '/')
  if (normalized.toLowerCase().startsWith(rootPrefix.toLowerCase()))
    normalized = normalized.slice(rootPrefix.length)
  return normalized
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
  rootDir = PROJECT_ROOT,
  precomputedHash?: string,
): Promise<{ isAdded?: true, imgHash: string }> {
  const nextPath = trimImgPath(newImgPath ?? imgPath, rootDir)

  // Use already stored hash if item persists and does not need a priority upgrade
  if (oldPathHash && newImgPath) {
    const oldHash = base
      ? tree.get(base.source, base.entry, base.meta, base.nbtHash)
      : oldPathHash[nextPath]
    const existing = oldHash ? asset.images[oldHash] : undefined
    if (oldHash && existing && pathPriority(nextPath) <= pathPriority(existing))
      return { imgHash: oldHash }
  }

  const imgHash = precomputedHash ?? await getHash(imgPath)
  const prevPath = asset.images[imgHash]

  if (prevPath && pathPriority(nextPath) <= pathPriority(prevPath))
    return { imgHash } // Already have this image at equal or higher priority

  // Write new hash into map
  asset.images[imgHash] = nextPath

  // Nothing to copy
  if (newImgPath === undefined) {
    if (oldPathHash) {
      if (prevPath && oldPathHash[prevPath] === imgHash)
        delete oldPathHash[prevPath]
      oldPathHash[nextPath] = imgHash
    }
    return { imgHash }
  }

  const destPath = pathResolve(rootDir, newImgPath)
  try {
    await copyFile(
      imgPath,
      destPath,
      oldPathHash ? constants.COPYFILE_EXCL : undefined,
    )
  }
  catch (err: any) {
    if (err?.code === 'EEXIST' && await getHash(destPath) === imgHash) {
      if (oldPathHash) {
        if (prevPath && oldPathHash[prevPath] === imgHash)
          delete oldPathHash[prevPath]
        oldPathHash[nextPath] = imgHash
      }
      return { imgHash }
    }
    if (asset.images[imgHash] === nextPath) {
      if (prevPath === undefined)
        delete asset.images[imgHash]
      else
        asset.images[imgHash] = prevPath
    }
    return { imgHash }
  }

  if (oldPathHash) {
    if (prevPath && oldPathHash[prevPath] === imgHash)
      delete oldPathHash[prevPath]
    oldPathHash[nextPath] = imgHash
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
  opts: { log?: (...args: any[]) => void, label?: string, rootDir?: string } = {},
) {
  const rootDir = opts.rootDir ?? PROJECT_ROOT
  const existedDirs = new Set(FastGlob.sync('i/*', { onlyDirectories: true, cwd: rootDir }))

  const bar = opts.log ? progress(opts.log, arr.length, { label: opts.label ?? 'Grabbing icons' }) : undefined
  let copied = 0
  let skipped = 0

  const prepared = arr.map((icon) => {
    const base = getBase(icon)
    const dest = `i/${base.source}`
    const newFileName = base.skipSubstr
      ? base.fileName
      : base.fileName.substring(base.source.length + 2)
    const newImgPath = join(dest, newFileName)
    return { base, dest, newImgPath, sortKey: trimImgPath(newImgPath, rootDir), key: itemKey(base) }
  })

  const toProcess: typeof prepared = []
  const batchKeys = new Set<string>()
  for (const item of prepared) {
    if (runItems?.has(item.key) || batchKeys.has(item.key)) {
      onAdd(false, arr.length, item.base)
      skipped++
      bar?.tick(1, { copied, skipped })
      continue
    }
    batchKeys.add(item.key)
    toProcess.push(item)
  }

  const vanilla = toProcess
    .filter(item => item.base.source === 'minecraft')
    .sort((a, b) => a.sortKey.localeCompare(b.sortKey))
  const other = toProcess
    .filter(item => item.base.source !== 'minecraft')
    .sort((a, b) => a.sortKey.localeCompare(b.sortKey))

  for (const phase of [vanilla, other]) {
    for (const group of chunk(phase, 1000)) {
      const hashed = await Promise.all(
        group.map(async (item) => {
          if (oldPathHash) {
            const oldHash = tree.get(item.base.source, item.base.entry, item.base.meta, item.base.nbtHash)
            const existing = oldHash ? asset.images[oldHash] : undefined
            if (oldHash && existing && pathPriority(item.sortKey) <= pathPriority(existing))
              return { ...item, imgHash: oldHash }
          }
          return { ...item, imgHash: await getHash(item.base.filePath) }
        }),
      )

      // Serialize items that share an imgHash within the chunk so a copy failure
      // rolls back cleanly and allows the next item with that hash to copy.
      const byHash = new Map<string, typeof hashed>()
      for (const item of hashed) {
        const list = byHash.get(item.imgHash)
        if (list)
          list.push(item)
        else
          byHash.set(item.imgHash, [item])
      }

      await Promise.all(
        [...byHash.values()].map(async (items) => {
          for (const item of items) {
            if (!existedDirs.has(item.dest)) {
              mkdirSync(pathResolve(rootDir, item.dest), { recursive: true })
              existedDirs.add(item.dest)
            }
            const res = await appendImage(item.base.filePath, item.newImgPath, item.base, rootDir, item.imgHash)
            if (asset.images[res.imgHash]) {
              tree.add({ ...item.base, imgHash: res.imgHash }, true)
              runItems?.add(item.key)
            }
            onAdd(!!res.isAdded, arr.length, item.base)
            if (res.isAdded)
              copied++
            else
              skipped++
            bar?.tick(1, { copied, skipped })
          }
        }),
      )
    }
  }

  bar?.done({ copied, skipped })
  flushHashCache()
}
