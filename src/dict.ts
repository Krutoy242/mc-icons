/**
 * One matchable item and how to build it from the `names` table.
 *
 * Lives in its own leaf module so the library entry point can reach it without
 * dragging in the interactive picker (ink + react — 700ms of import on its own).
 */

import { getIcon } from './getIcon.js'
import { asset } from './tool/assets.js'

export interface DictEntry {
  name: string
  name_low: string
  id: string
  modname: string
  /** Lowercased {@link abbr} of the mod name — what `(option)` matches against. */
  modAbbr: string
  source: string
  entry: string
  meta: string
  sNbt: string | undefined
}

/**
 * Capital letters of a mod name: `Extra Utilities 2` → `EU2`.
 * Display case is kept — {@link DictEntry.modAbbr} lowercases it for matching.
 */
export function abbr(modname: string): string {
  return modname
    .replace(/(?:^|[\s_-])([a-z])/g, (_, r) => r.toUpperCase()) // Capitalize word initials
    .replace(/[\W_a-z]/g, '') // Remove special chars and lowercase
}

/** Build an entry from a `names` row. `id` is `source:entry[:meta[:sNbt]]`. */
export function makeEntry(name: string, id: string): DictEntry {
  let [source, entry, meta, ...rest] = id.split(':')
  meta ??= ''
  const modname = asset.mods[source] || source

  return {
    name,
    id,
    source,
    entry,
    meta,
    sNbt: rest.join(':'),
    modname,
    name_low: name.toLowerCase(),
    modAbbr: abbr(modname).toLocaleLowerCase(),
  }
}

/**
 * {@link getIcon} for an entry, `undefined` instead of a throw.
 *
 * A malformed database row is an author-side problem; a consumer asking "which
 * items could this name mean" should still get an answer for the other rows.
 */
export function iconOf(entry: DictEntry): string | undefined {
  try {
    return getIcon([entry.source, entry.entry, entry.meta, entry.sNbt])
  }
  catch {
    return undefined
  }
}
