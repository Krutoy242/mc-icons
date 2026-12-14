import type { AmbiguityResolver, MatchStage } from './ambiguity.js'
import type { DictEntry } from './dict.js'
import { iconOf } from './dict.js'
import { refine } from './modifiers.js'
import { rankCandidates } from './suggest.js'

export interface RgxExecIconMatch extends RegExpMatchArray {
  index: number
  input: string
  groups: {
    capture: string
    tail?: string
    option?: string
  }
}

/** Everything matching needs from the outside world. See `src/engine.ts`. */
export interface MatchDeps {
  /** Items whose display name equals the capture, case-insensitively. */
  byName: (name: string) => DictEntry[]
  /** Item behind a `<mod:entry:meta>` capture. */
  byCommandString: (capture: string) => DictEntry[] | undefined
  /** Prefix/word search over every item name. */
  trieSearch: (capture: string) => DictEntry[]
  /** Nearest names by edit distance, for typos. */
  fuzzy: (capture: string) => DictEntry[]
  /** Who decides when several items remain. */
  ambiguity: AmbiguityResolver
}

/**
 * Matches `[capture]` optionally followed by ` (option)`, but never a markdown
 * link `[text](url)` — the negative lookahead on `(` skips those.
 * @example Ignore markdown links | [docs](https://example.com) => (none)
 */
export const capture_rgx
  = /\[(?<capture><[^>\r\n]+>|[^\][\r\n]+)\](?!\()(?<tail>[ \t]+\((?<option>[^)\r\n]+)\))?/g

/**
 * Narrow results by the trailing `(option)`: a bare number filters by metadata,
 * anything else matches a mod by its source id, full name or abbreviation.
 * @example Use numbers as metadata | [Flag] (1) => openblocks/flag__1 ; [Flag] (0) => openblocks/flag__0
 * @example Specify mod by name, shorthand or abbreviation | [Ash] (forestry) => forestry/ash__0 ; [Green wall] (Actually Additions) => actuallyadditions/block_testifi_bucks_green_fence__0 ; [Fan] (cyclicmagic) => cyclicmagic/fan__0
 */
export function filterByOption(result: DictEntry[], option?: string): DictEntry[] {
  if (!option)
    return result

  // This is number
  if (/^\d+$/.test(option)) {
    return result.filter(d => d.meta === option)
  }

  // This option is mod name or Abbr
  const option_low = option.toLocaleLowerCase()
  return result.filter(
    d =>
      d.modAbbr.startsWith(option_low)
      || d.modname.toLocaleLowerCase().startsWith(option_low)
      || d.source.startsWith(option_low),
  )
}

/** Brackets markdown itself owns: task-list checkboxes, GitHub alerts, and version headers. */
const NOT_AN_ITEM = /^(?:x|!(?:note|tip|important|warning|caution)|v?\d+(?:\.\d+)+(?:[-+][\w.-]+)?)$/i

/**
 * Whether a capture is worth looking up at all. Task lists and alert markers
 * sit in documents by the thousand and none of them is ever an item, so they
 * are dropped before matching rather than reported as not found.
 * @param capture Text inside the brackets.
 */
export function isItemCapture(capture: string): boolean {
  const trimmed = capture.trim()
  return !!trimmed && !NOT_AN_ITEM.test(trimmed)
}

/**
 * Resolve one `[capture]` match to its dictionary entries, walking the matching
 * strategies in {@link attempts} order (exact name, Minecraft-preferred, trie,
 * fuzzy) and narrowing with the option/modifier/same-image filters.
 * @example Items with exact match | [Beacon] => minecraft/beacon__0
 * @example Names match case-insensitively | [beacon] => minecraft/beacon__0
 * @example Item from Minecraft picked first | [Glass] => minecraft/glass__0
 * @example Output first items when all share one icon | [Advanced Pocket] (CC) => computercraft/pocket_computer__1
 * @example Ignore checkbox `[x]` and empty captures | [x] => (none)
 * @example Ignore GitHub alert markers | [!WARNING] => (none)
 * @example Unknown names are left untouched | [ZZZNonExistentItemZZZ] => (none)
 */
export async function iconizeMatch(
  match: RgxExecIconMatch,
  deps: MatchDeps,
): Promise<DictEntry[] | undefined> {
  /**
   * Full capture inside [] and without changes, like (Every)
   */
  const rawCapture = match.groups.capture

  /**
   * Options that comes after capture
   * @example [Capture] (option)
   */
  const { option } = match.groups

  if (!isItemCapture(rawCapture))
    return

  /**
   * Capture inside [], removed wildcards
   * @example [Capture] (option)
   */
  const { capture, modifierFilter } = refine(rawCapture)

  for await (const [stage, list] of attempts()) {
    if (!list?.length)
      continue

    let result = filterByOption(list, option)
    if (!result.length)
      continue

    // Same image filter: collapse duplicates sharing a real icon, preferring vanilla `minecraft`
    // over earlier mods so alphabetical ordering never evicts a vanilla entry.
    const seenIcons = new Map<string, number>()
    const deduped: DictEntry[] = []
    for (const e of result) {
      const icon = iconOf(e)
      if (icon === undefined) {
        deduped.push(e)
        continue
      }
      const prevIdx = seenIcons.get(icon)
      if (prevIdx === undefined) {
        seenIcons.set(icon, deduped.length)
        deduped.push(e)
      }
      else if (e.source === 'minecraft' && deduped[prevIdx].source !== 'minecraft') {
        deduped[prevIdx] = e
      }
    }
    result = deduped

    let final: boolean | undefined
    ;[result, final] = await modifierFilter(result)
    if (!result.length)
      continue
    if (final || result.length === 1)
      return result

    if (stage === 'name') {
      const fromMC = result.filter(r => r.source === 'minecraft')
      if (fromMC.length === 1)
        return fromMC
    }

    // Attempts found items, but we still have too many
    if (result.length > 1) {
      const resolved = await deps.ambiguity.pick(
        rawCapture,
        rankCandidates(capture, result),
        match,
        stage,
      )
      return resolved ? [resolved] : undefined
    }
  }

  // result.length === 0
  return undefined

  async function* attempts(): AsyncGenerator<[MatchStage, DictEntry[] | undefined]> {
    // Command string [<minecraft:coal>]
    yield ['id', deps.byCommandString(capture)]

    // Exact lowercase name [Coal]
    yield ['name', deps.byName(capture)]

    // Trie search [NanoSuit]
    // Ends here if result have members
    yield ['trie', deps.trieSearch(capture)]

    yield ['fuzzy', deps.fuzzy(capture)]
  }
}
