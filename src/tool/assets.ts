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
      // Keep one entry per distinct image path, preferring vanilla `minecraft:*`
      // over alphabetically earlier mods while staying O(m).
      const seen = new Map<string, number>()
      const arr: string[] = []
      for (let j = 0; j < list.length; j++) {
        const p = imgPaths[j]
        if (p === undefined)
          continue
        const id = list[j]
        const prevIdx = seen.get(p)
        if (prevIdx === undefined) {
          seen.set(p, arr.length)
          arr.push(id)
        }
        else if (id.startsWith('minecraft:') && !arr[prevIdx].startsWith('minecraft:')) {
          arr[prevIdx] = id
        }
      }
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

  // Prune unreferenced image hashes left behind by hash updates (keep placeholder/* for dedup)
  if (store.images && store.items) {
    const usedHashes = new Set<string>()
    for (const entries of Object.values(store.items)) {
      for (const metas of Object.values(entries)) {
        for (const nbts of Object.values(metas)) {
          for (const hash of Object.values(nbts))
            usedHashes.add(hash)
        }
      }
    }
    for (const [hash, imgPath] of Object.entries(store.images)) {
      if (!usedHashes.has(hash) && !imgPath.startsWith('placeholder/'))
        delete store.images[hash]
    }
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
