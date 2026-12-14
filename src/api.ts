/**
 * mc-icons as a library.
 *
 * ```ts
 * import { McIcons } from 'mc-icons'
 *
 * const icons = new McIcons({ modpack: 'e2ee', treshold: 2 })
 * const res = await icons.resolve('Scanner')
 * if (res.status === 'ambiguous')
 *   console.log(res.candidates.map(c => `${c.snippet}  ${c.modname}`))
 * // [Scanner] (EU2)        Extra Utilities 2
 * // [Scanner] (IC2)        IndustrialCraft 2
 * // [Scanner] (RFT)        RFTools
 * // [Scanner] (Scannable)  Scannable
 * ```
 *
 * Every `snippet` above has been resolved back through the same pipeline before
 * being handed out, so pasting one into a document is guaranteed to produce that
 * exact item — a suggestion is never a guess.
 *
 * {@link McIcons.iconify} does the whole document at once and hands back the
 * rewritten text, which is what the CLI itself is built on.
 *
 * Importing this module deliberately avoids the interactive picker, whose ink +
 * react dependency costs ~700ms of module loading on its own.
 */

import type { AmbiguityResolver, MatchStage } from './ambiguity.js'
import type { DictEntry } from './dict.js'
import type { EngineOptions } from './engine.js'
import type { RgxExecIconMatch } from './iconizeMatch.js'
import { Collector, skipAmbiguity } from './ambiguity.js'
import { abbr, iconOf } from './dict.js'
import { Engine } from './engine.js'
import { capture_rgx, isItemCapture } from './iconizeMatch.js'
import isgd from './lib/isgd.js'
import { candidateSnippets } from './suggest.js'

/** jsDelivr is globally cached; raw.githubusercontent.com is rate-limited and uncached. */
export const DEFAULT_REPO = 'https://cdn.jsdelivr.net/gh/Krutoy242/mc-icons@master/i/'

export interface McIconsOptions extends EngineOptions {
  /** How many candidates an ambiguous answer carries suggestions for. Default 8. */
  maxCandidates?: number
}

export interface Item {
  /** Display name of the item, e.g. `OD Scanner`. */
  name: string
  /** Full id, `mod:entry:meta[:{nbt}]`. */
  id: string
  /** Mod name, e.g. `Extra Utilities 2`. */
  modname: string
  /** Mod abbreviation in display case, e.g. `EU2`. */
  mod: string
  /** Icon path without repo prefix or extension, e.g. `extrautils2/scanner__0`. */
  icon?: string
}

export interface Candidate extends Item {
  /**
   * Markdown that resolves to exactly this item — `[Scanner] (EU2)`, or
   * `[<extrautils2:scanner:0>]` when nothing shorter is unambiguous.
   */
  snippet: string
}

export type Resolution
  /** One or more items, and no question to ask. */
  = | { status: 'resolved', query: string, capture: string, items: Item[] }
  /**
   * Several items match; `candidates` says how to tell them apart. `via` is how
   * they were found — `fuzzy` means the text matched nothing and these are just
   * the nearest names.
   */
    | { status: 'ambiguous', query: string, capture: string, candidates: Candidate[], total: number, via: MatchStage }
  /** Nothing matched, not even approximately. */
    | { status: 'unknown', query: string, capture: string }

/**
 * A candidate as one line of human-facing text: `[Scanner] (EU2)`, plus the
 * mod's full name whenever the abbreviation hides it.
 */
export function describeCandidate(candidate: Candidate): string {
  return candidate.snippet.includes(`(${candidate.mod})`)
    ? `${candidate.snippet}  — ${candidate.modname}`
    : candidate.snippet
}

export interface IconifyOptions {
  /** Link prefix every icon path is appended to. Default {@link DEFAULT_REPO}. */
  repo?: string
  /** Shorten every link through is.gd — one network request per icon. */
  short?: boolean
  /** Who decides when a capture matches several items. Default: leave it alone. */
  ambiguity?: AmbiguityResolver
  /** One tick per capture examined and per link resolved, for a progress line. */
  onProgress?: (event: 'capture' | 'link') => void
}

export interface IconifyResult {
  /** The markdown, with every resolved capture replaced by its icon links. */
  text: string
  /** How many captures became icons. */
  replaced: number
  /** Captures left as they were, with suggestions for what to write instead. */
  problems: Resolution[]
}

function toItem(entry: DictEntry): Item {
  return {
    name: entry.name,
    id: entry.id,
    modname: entry.modname,
    mod: abbr(entry.modname),
    icon: iconOf(entry),
  }
}

export class McIcons {
  private engine: Engine
  private maxCandidates: number

  constructor(options: McIconsOptions = {}) {
    this.engine = new Engine(options)
    this.maxCandidates = options.maxCandidates ?? 8
  }

  /**
   * Resolve a single item reference: a bare name (`Scanner`), a bracketed
   * capture with options (`[Scanner] (EU2)`, `[Mossy Wall (every)]`) or an id
   * (`[<minecraft:coal:1>]`).
   */
  async resolve(query: string): Promise<Resolution> {
    const trimmed = query.trim()
    let match: RgxExecIconMatch | undefined
    if (trimmed.startsWith('[')) {
      for (const m of Engine.matches(trimmed)) {
        if (m.index === 0 && m[0].length === trimmed.length) {
          match = m
          break
        }
      }
      // Reject empty brackets, markdown links, and bracketed captures rejected by isItemCapture
      // rather than falling back to bare-name matching.
      if (!match) {
        if (/^\[\]$|^\[[^\][\r\n]*\]\(/.test(trimmed))
          return { status: 'unknown', query, capture: query }
        const raw = trimmed.matchAll(capture_rgx).next().value
        if (raw && raw.index === 0 && raw[0].length === trimmed.length)
          return { status: 'unknown', query, capture: query }
      }
    }
    if (!match && isItemCapture(trimmed)) {
      match = Object.assign([`[${trimmed}]`], {
        index: 0,
        input: `[${trimmed}]`,
        groups: { capture: trimmed },
      }) as RgxExecIconMatch
    }
    if (!match)
      return { status: 'unknown', query, capture: query }
    return (await this.resolveMatch(match, skipAmbiguity, query)).resolution
  }

  /** {@link resolve} for many references, sequentially — the indexes are shared. */
  async resolveAll(queries: Iterable<string>): Promise<Resolution[]> {
    const out: Resolution[] = []
    for (const query of queries)
      out.push(await this.resolve(query))
    return out
  }

  /** Resolve every `[capture]` found in a markdown text, in document order. */
  async scan(markdown: string): Promise<Resolution[]> {
    const out: Resolution[] = []
    for (const match of Engine.matches(markdown))
      out.push((await this.resolveMatch(match, skipAmbiguity)).resolution)
    return out
  }

  /**
   * Rewrite a markdown text, turning every `[Item Name]` it can resolve into an
   * icon link. Nothing is written to disk and nothing is prompted for: what
   * could not be resolved comes back in `problems`, suggestions included.
   */
  async iconify(markdown: string, options: IconifyOptions = {}): Promise<IconifyResult> {
    const { repo = DEFAULT_REPO, short = false, ambiguity = skipAmbiguity, onProgress } = options

    const found: { start: number, end: number, items: { name: string, icon: string }[] }[] = []
    const problems: Resolution[] = []

    for (const match of Engine.matches(markdown)) {
      onProgress?.('capture')
      const { resolution, entries } = await this.resolveMatch(match, ambiguity)
      if (resolution.status !== 'resolved') {
        problems.push(resolution)
        continue
      }
      const items = entries!
        .map(entry => ({ name: entry.name, icon: iconOf(entry) }))
        .filter((item): item is { name: string, icon: string } => !!item.icon)
      if (items.length)
        found.push({ start: match.index, end: match.index + match[0].length, items })
      else
        problems.push({ status: 'unknown', query: match[0], capture: match.groups.capture })
    }

    const links = await Promise.all(
      found.flatMap(({ items }) => items.map(async ({ icon }) => {
        const full = `${repo}${icon}.png`
        const link = short ? await isgd(full) : full
        onProgress?.('link')
        return link
      })),
    )

    let text = ''
    let cursor = 0
    let k = 0
    let replaced = 0
    for (const { start, end, items } of found) {
      if (start < cursor) {
        k += items.length
        continue
      }
      text += markdown.slice(cursor, start)
      const images = items
        .map(({ name }) => `![](${links[k++]} "${name.replace(/"/g, '\\"')}")`)
        .join('')
      text += images
      cursor = end
      replaced++
    }
    text += markdown.slice(cursor)

    return { text, replaced, problems }
  }

  /**
   * One match, resolved through the pipeline. The entries come back alongside
   * the {@link Resolution} because rendering needs them, and the candidates a
   * skipped ambiguity was made from are what turn into suggestions.
   * @param match Capture to resolve.
   * @param ambiguity Consulted when several items remain.
   * @param query Text to report back, when it differs from the matched snippet.
   */
  private async resolveMatch(
    match: RgxExecIconMatch,
    ambiguity: AmbiguityResolver,
    query = match[0],
  ): Promise<{ resolution: Resolution, entries?: DictEntry[] }> {
    const capture = match.groups.capture
    const collector = new Collector(ambiguity)
    const entries = await this.engine.resolve(match, collector)

    if (entries?.length)
      return { resolution: { status: 'resolved', query, capture, items: entries.map(toItem) }, entries }

    if (!collector.candidates.length)
      return { resolution: { status: 'unknown', query, capture } }

    const candidates: Candidate[] = []
    for (const entry of collector.candidates.slice(0, this.maxCandidates))
      candidates.push({ ...toItem(entry), snippet: await this.snippetFor(capture, entry) })

    return {
      resolution: {
        status: 'ambiguous',
        query,
        capture,
        candidates,
        total: collector.candidates.length,
        via: collector.stage,
      },
    }
  }

  /**
   * First proposal from {@link candidateSnippets} that actually resolves back to
   * `target`. The full id closes the list, so this always returns something.
   */
  private async snippetFor(capture: string, target: DictEntry): Promise<string> {
    let last = ''
    for (const snippet of candidateSnippets(capture, target)) {
      last = snippet
      const [match] = Engine.matches(snippet)
      if (!match || match.index !== 0 || match[0].length !== snippet.length)
        continue
      const entries = await this.engine.resolve(match, skipAmbiguity)
      if (entries?.length === 1 && entries[0].id === target.id)
        return snippet
    }
    return last
  }
}
