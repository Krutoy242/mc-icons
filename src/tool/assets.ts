import type { Tree } from './types.js'

import { statSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { computeStoreDigest, countStoreRows, DB_PATH, loadFromDb, readStoreDigest, writeStore, writeStoreDigest } from './db.js'
import { formatBytes, progress } from './progress.js'
import { tree } from './tree.js'

const store = {
  /** Map of `imgHash: source/entry__meta` */
  images: <{ [imgHash: string]: string } | undefined>undefined,

  /** Tree of items and their image hashes */
  items: <Tree<string> | undefined>undefined,

  /** Mods that have items in specified modpack */
  modpacks: <{ [modShortand: string]: string[] } | undefined>undefined,

  /** Map of mod names */
  mods: <{ [modId: string]: string } | undefined>undefined,

  /** List of full serialized items based on their name */
  names: <{ [name: string]: string[] } | undefined>undefined,

  /** NbtHash: sNbt */
  nbt: <{ [nbtHash: string]: string } | undefined>undefined,
}

type AssetKey = keyof typeof store

function loadAsset<K extends AssetKey>(key: K) {
  return loadFromDb(key)
}

/**
 * Whether an asset is already materialized in memory. `getIcon` uses this to
 * decide between the in-memory store (populated during preparse) and direct
 * database point-lookups (the shipped read path).
 */
export function isAssetLoaded(key: AssetKey): boolean {
  return store[key] !== undefined
}

type NoUndefinedField<T> = { [P in keyof T]-?: NonNullable<T[P]> }
type AssetStorage = NoUndefinedField<typeof store>

class Asset implements AssetStorage {
  public get images(): AssetStorage['images'] {
    return (store.images ??= loadAsset('images'))
  }

  public get items(): AssetStorage['items'] {
    return (store.items ??= loadAsset('items'))
  }

  public get modpacks(): AssetStorage['modpacks'] {
    return (store.modpacks ??= loadAsset('modpacks'))
  }

  public get mods(): AssetStorage['mods'] {
    return (store.mods ??= loadAsset('mods'))
  }

  public get names(): AssetStorage['names'] {
    return (store.names ??= loadAsset('names'))
  }

  public get nbt(): AssetStorage['nbt'] {
    return (store.nbt ??= loadAsset('nbt'))
  }

  // --------------------------------------------
  // Other Fields
  // --------------------------------------------

  private _nbtHash?: { [sNbt: string]: string }
  public get nbtHash() {
    return this._nbtHash ??= Object.fromEntries(Object.entries(this.nbt).map(([k, v]) => [v, k]))
  }

  private _names_low?: { [k: string]: string }
  public get names_low() {
    return this._names_low ??= Object.fromEntries(
      Object.entries(this.names).map(([k]) => [k.toLowerCase(), k]),
    )
  }
}

export const asset = new Asset()

function naturalSort(a: string, b: string) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
}

function lenNaturalSort(a: string, b: string) {
  return a.length - b.length || naturalSort(a, b)
}

export async function saveAssets(log?: (...args: any[]) => void) {
  // Sort names
  if (store.names) {
    const newNames: typeof store.names = {}
    const sortedKeys = Object.keys(store.names).sort(lenNaturalSort)
    for (const name of sortedKeys) {
      newNames[name] = store.names[name].sort(naturalSort)
    }
    store.names = newNames

    const nameKeys = Object.keys(store.names)
    const nameBar = log ? progress(log, nameKeys.length, { label: 'Filtering names' }) : undefined

    // Track the surviving-name count incrementally. Recomputing
    // `Object.keys(store.names).length` per iteration would be O(n²) (~780M ops
    // on 28k names) and, because tick's metadata arg is evaluated eagerly at the
    // call site, the bar's throttle would NOT save us. Must stay O(1) per tick.
    let kept = nameKeys.length

    // Filter names without images and same images
    for (const name of nameKeys) {
      nameBar?.tick(1, { kept })
      const list = store.names[name]
      const imgPaths = list.map((id) => {
        const [source, entry, meta, ...rest] = id.split(':')

        // Skip wildcards
        if (meta === '32767')
          return undefined

        const nbtHash = asset.nbtHash[rest.join(':')]
        const hash = tree.get(source, entry, meta, nbtHash)

        // Item name+id doesnt have image
        if (!hash)
          return undefined

        // Do not store any items without texture
        const imgPath = asset.images[hash]

        // exception for null itself
        if (id === 'placeholder:null')
          return imgPath

        return imgPath === 'placeholder/null' ? undefined : imgPath
      })
      // Keep the first occurrence of each distinct image path, dropping
      // undefined and later duplicates. Was O(m²) (nested i<j scan) — the
      // Set makes it O(m) and was the cause of the multi-minute "Saving
      // assets" stall on names with large id lists.
      const seen = new Set<string>()
      const arr = list.filter((_id, j) => {
        const p = imgPaths[j]
        if (p === undefined || seen.has(p))
          return false
        seen.add(p)
        return true
      })
      if (arr.length) {
        store.names[name] = arr
      }
      else {
        delete store.names[name]
        kept--
      }
    }

    nameBar?.done({ kept })
  }

  const data = store as Parameters<typeof writeStore>[0]

  // Compute a deterministic digest of the logical content.
  // If it matches what was written last time, skip the rewrite entirely
  // (avoid pointless file churn and the git-add of an unchanged DB).
  const digest = computeStoreDigest(data)
  const prev = readStoreDigest()

  if (digest === prev) {
    log?.('Content unchanged — skipping DB write')
    return
  }

  if (log) {
    const total = countStoreRows(data)
    const writeBar = progress(log, total, { label: 'Saving assets' })
    let lastSizeAt = 0
    let lastSize = 0
    writeStore(data, (rows) => {
      const now = performance.now()
      if (now - lastSizeAt > 400) {
        lastSizeAt = now
        try {
          lastSize = statSync(DB_PATH).size
        }
        catch {}
      }
      writeBar.set(rows, { db: formatBytes(lastSize) })
    })
    let finalSize = lastSize
    try {
      finalSize = statSync(DB_PATH).size
    }
    catch {}
    writeBar.done({ db: formatBytes(finalSize) })
  }
  else {
    writeStore(data)
  }

  writeStoreDigest(digest)
}
