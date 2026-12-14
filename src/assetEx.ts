import type { DictEntry } from './dict.js'
import type { Tree } from './tool/types.js'
import { baseFromID } from './base.js'
import { makeEntry } from './dict.js'
import { firstOf } from './lib/firstOf.js'
import { asset } from './tool/assets.js'
import { dbNameById, dbNamesByName } from './tool/db.js'

// TODO: Gas and fluid should not be in every modpack
/**
 * Sources kept regardless of the modpack filter, so `(fluid)`/gas/placeholder
 * captures always resolve.
 *
 * `minecraft` is here because a modpack's source list is derived from its mods,
 * where vanilla is never listed — without this, `--modpack=e2ee` hid every
 * vanilla item and sent `[Beacon]` to whichever mod also has one.
 * @example Use (fluid) postfix to get a fluid | [Enriched Lava] (fluid) => fluid/enrichedlava
 * @example Predefined placeholders | [<placeholder:pickaxe:3>][<placeholder:jackhammer:15>][<placeholder:null>] => placeholder/pickaxe__3,placeholder/jackhammer__15,placeholder/null
 */
const whitelistSources = ['minecraft', 'gas', 'fluid', 'placeholder', 'aspect', 'particle']

export interface AssetExOptions {
  /** Modpack shorthand (`e2ee`) to filter sources by, or nothing for all items. */
  modpack?: string
}

/**
 * The item dictionary, in two speeds.
 *
 * {@link byName} and {@link getById} answer from indexed single-row queries, so
 * checking a handful of names costs milliseconds. Only the searches that
 * inherently need every item — trie and fuzzy — reach for
 * {@link nameDictionary} and pay its build.
 */
export class AssetEx {
  private _nameDictionary?: DictEntry[]
  private lookupTree?: Tree<DictEntry>
  /** `name_low` → entries. Filled per-query on the fast path, wholly by {@link initDict}. */
  private byNameCache = new Map<string, DictEntry[]>()

  constructor(public options: AssetExOptions = {}) {}

  /** Whether an id survives the modpack filter. */
  private allows(id: string): boolean {
    const source = id.slice(0, id.indexOf(':'))
    return whitelistSources.includes(source) || !this.modpackMap || !!this.modpackMap[source]
  }

  /** Entries whose display name equals `name`, case-insensitively. */
  public byName(name: string): DictEntry[] {
    const key = name.toLowerCase()
    const cached = this.byNameCache.get(key)
    if (cached)
      return cached

    // A miss against the full dictionary is authoritative — no query can help
    if (this._nameDictionary)
      return []

    const list = dbNamesByName(name)
      .filter(row => this.allows(row.id))
      .map(row => makeEntry(row.name, row.id))
    this.byNameCache.set(key, list)
    return list
  }

  public getById(id: string): DictEntry | undefined {
    // Ids are stored verbatim in `names`, so the common `<mod:entry:meta>`
    // capture needs one query. Wildcards and omitted metas fall through to the
    // tree below, which knows how to pick a substitute.
    if (!this._nameDictionary) {
      const name = dbNameById(id)
      if (name)
        return this.allows(id) ? makeEntry(name, id) : undefined
    }

    if (!this.lookupTree)
      this.initDict()
    const [source, entry, meta, sNbt] = baseFromID(id)
    const def = this.lookupTree![source]?.[entry]
    if (!def)
      return undefined
    const dm
      = meta && meta !== '*' && meta !== '32767'
        ? def[meta]
        : firstOf(def, '', 0, '0', '*')
    if (!dm)
      return undefined
    return sNbt ? dm[sNbt] : firstOf(dm, '', '{}')
  }

  private initDict() {
    const lookupTree: Tree<DictEntry> = {}
    const dictionary: DictEntry[] = []
    this.byNameCache.clear()

    // Init unique names
    for (const [name, list] of Object.entries(asset.names)) {
      const sameName: DictEntry[] = []
      for (const id of list) {
        if (!this.allows(id))
          continue

        const newEntry = makeEntry(name, id)
        const { source, entry, meta, sNbt } = newEntry

        dictionary.push(newEntry)
        sameName.push(newEntry)
        ;(((lookupTree[source] ??= {})[entry] ??= {})[meta] ??= {})[sNbt as string]
          = newEntry
      }

      // Names differing only in case share one bucket, same as `byName` reads it
      const key = name.toLowerCase()
      const bucket = this.byNameCache.get(key)
      if (bucket)
        bucket.push(...sameName)
      else
        this.byNameCache.set(key, sameName)
    }

    this.lookupTree = lookupTree
    this._nameDictionary = dictionary
  }

  private _modpackMap: { [source: string]: true } | undefined
  public get modpackMap() {
    if (!this.options.modpack)
      return undefined

    if (this._modpackMap)
      return this._modpackMap

    const sourcesList = asset.modpacks[this.options.modpack]
    if (!sourcesList?.length)
      throw new Error(`This modpack didnt exist: ${this.options.modpack}`)

    return this._modpackMap = Object.fromEntries(
      sourcesList.map(s => [s, true]),
    )
  }

  /** Every item in the pack — the price of admission for trie and fuzzy search. */
  public get nameDictionary(): DictEntry[] {
    if (!this._nameDictionary)
      this.initDict()
    return this._nameDictionary!
  }
}
