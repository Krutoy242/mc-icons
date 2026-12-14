/**
 * The matching machinery, minus every opinion about input and output.
 *
 * Holds the three indexes an item search can need and builds each only when a
 * capture actually reaches that far: a name that exists costs two SQL queries,
 * while a typo pays for the dictionary, the trie and the BK-tree. The CLI, the
 * library API and the example runner all drive matching through this one class.
 */

import type { AmbiguityResolver } from './ambiguity.js'
import type { AssetExOptions } from './assetEx.js'
import type { DictEntry } from './dict.js'
import type { MatchDeps, RgxExecIconMatch } from './iconizeMatch.js'
import { TrieSearch } from '@committed/trie-search'
import { AssetEx } from './assetEx.js'
import { capture_rgx, iconizeMatch, isItemCapture } from './iconizeMatch.js'
import { FuzzyResolver } from './lib/fuzzy.js'
import { getTrieSearch } from './trie.js'

export interface EngineOptions extends AssetExOptions {
  /** Levenshtein name mistake threshold. */
  treshold?: number
  /** Maximum amount of items in multiple results. */
  max?: number
  /** Called before a slow index build, so a CLI can say why it is waiting. */
  onIndex?: (message: string) => void
}

export class Engine {
  readonly assetEx: AssetEx
  private trie?: TrieSearch<DictEntry>
  private fuzzyResolver?: FuzzyResolver

  constructor(readonly options: EngineOptions = {}) {
    this.assetEx = new AssetEx(options)
  }

  /**
   * Every `[capture]` of a markdown text that could name an item, in document
   * order. Markdown's own brackets — task lists, GitHub alerts, code blocks,
   * inline code, and reference links — never surface.
   */
  static* matches(md: string): Generator<RgxExecIconMatch> {
    const { excluded, refLabels } = scanMarkdownExclusions(md)
    const skippedRefLabelStarts = new Set<number>()

    for (const match of md.matchAll(capture_rgx)) {
      const start = match.index
      const end = start + match[0].length
      if (overlapsRanges(start, end, excluded) || skippedRefLabelStarts.has(start))
        continue

      // Skip `[text][label]` and `[text][]` when the label is a defined markdown reference.
      if (!match.groups?.tail && md[end] === '[') {
        const closeIdx = md.indexOf(']', end + 1)
        if (closeIdx !== -1 && !md.slice(end + 1, closeIdx).includes('\n')) {
          const rawLabel = md.slice(end + 1, closeIdx).trim().toLowerCase()
          const resolvedLabel = rawLabel || (match.groups?.capture ?? '').trim().toLowerCase()
          if (refLabels.has(resolvedLabel)) {
            skippedRefLabelStarts.add(end)
            continue
          }
        }
      }

      if (!isItemCapture(match.groups?.capture ?? ''))
        continue

      yield match as RgxExecIconMatch
    }
  }

  /** Resolve one match, asking `ambiguity` whenever several items remain. */
  async resolve(
    match: RgxExecIconMatch,
    ambiguity: AmbiguityResolver,
  ): Promise<DictEntry[] | undefined> {
    return iconizeMatch(match, this.deps(ambiguity))
  }

  private deps(ambiguity: AmbiguityResolver): MatchDeps {
    return {
      ambiguity,
      byName: name => this.assetEx.byName(name),
      byCommandString: capture => this.byCommandString(capture),
      trieSearch: capture => getTrieSearch(capture, this.getTrie()),
      fuzzy: capture => this.getFuzzy().resolve(
        capture,
        this.options.treshold ?? 0,
        this.options.max ?? 64,
      ),
    }
  }

  /**
   * Resolve a full command-string capture `<mod:name:meta:{nbt}>` straight to its
   * item, bypassing name matching.
   * @example Capture by full id `<mod:name:meta:{nbt}>` | [<tconstruct:large_plate:0:{Material:"fierymetal"}>] => tconstruct/large_plate__0__b1173263 ; [<minecraft:coal:1>] => minecraft/coal__1
   */
  private byCommandString(capture: string): DictEntry[] | undefined {
    const id = capture.match(/^<(.+)>$/)?.[1]
    if (!id)
      return undefined
    const entry = this.assetEx.getById(id)
    return entry ? [entry] : undefined
  }

  private getTrie(): TrieSearch<DictEntry> {
    if (!this.trie) {
      const dictionary = this.assetEx.nameDictionary
      this.options.onIndex?.(`Map Trie [${dictionary.length}]`)
      const trie = new TrieSearch<DictEntry>(['name'], { idFieldOrFunction: 'id' })
      trie.addAll(dictionary)
      this.trie = trie
    }
    return this.trie
  }

  private getFuzzy(): FuzzyResolver {
    if (!this.fuzzyResolver) {
      const dictionary = this.assetEx.nameDictionary
      this.options.onIndex?.(`Fuzzy names [${dictionary.length}]`)
      this.fuzzyResolver = new FuzzyResolver(dictionary)
    }
    return this.fuzzyResolver
  }
}

type Span = [start: number, end: number]

function overlapsRanges(start: number, end: number, ranges: Span[]): boolean {
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const [s, e] = ranges[mid]
    if (end <= s)
      hi = mid - 1
    else if (start >= e)
      lo = mid + 1
    else
      return true
  }
  return false
}

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/
const REF_DEF_RE = /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*(?:<[^<>\r\n]*>|(?=[a-z][a-z0-9+.-]*:|\/\/|[#/?]|[^\s<>]*[/?#]|[^\s<>]*\.[a-z])[^\s<>]+)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?[ \t]*$/i

function scanMarkdownExclusions(md: string): { excluded: Span[], refLabels: Set<string> } {
  const excluded: Span[] = []
  const refLabels = new Set<string>()

  let fenceChar = ''
  let fenceLen = 0
  let fenceStart = -1

  let i = 0
  while (i < md.length) {
    const nl = md.indexOf('\n', i)
    const lineEnd = nl === -1 ? md.length : nl + 1
    const rawLine = md.slice(i, nl === -1 ? md.length : nl).replace(/\r$/, '')

    if (fenceChar) {
      const trimmed = rawLine.trimStart()
      const indent = rawLine.length - trimmed.length
      if (indent <= 3 && trimmed.startsWith(fenceChar.repeat(fenceLen))) {
        const closeRe = fenceChar === '`' ? /^`+[ \t]*$/ : /^~+[ \t]*$/
        if (closeRe.test(trimmed)) {
          excluded.push([fenceStart, lineEnd])
          fenceChar = ''
          fenceLen = 0
          fenceStart = -1
        }
      }
      i = lineEnd
      continue
    }

    const openMatch = FENCE_OPEN_RE.exec(rawLine)
    if (openMatch) {
      const rest = rawLine.slice(openMatch[0].length)
      if (!(openMatch[1][0] === '`' && rest.includes('`'))) {
        fenceChar = openMatch[1][0]
        fenceLen = openMatch[1].length
        fenceStart = i
        i = lineEnd
        continue
      }
    }

    const refMatch = REF_DEF_RE.exec(rawLine)
    if (refMatch) {
      refLabels.add(refMatch[1].trim().toLowerCase())
      excluded.push([i, lineEnd])
      i = lineEnd
      continue
    }

    // Inline code spans on this line (backtick runs of matching length)
    let j = 0
    while (j < rawLine.length) {
      if (rawLine[j] !== '`') {
        j++
        continue
      }
      let tickEnd = j
      while (tickEnd < rawLine.length && rawLine[tickEnd] === '`')
        tickEnd++
      const tickLen = tickEnd - j
      // Find matching closing run of exact length `tickLen`
      let k = tickEnd
      let closeEnd = -1
      while (k < rawLine.length) {
        if (rawLine[k] !== '`') {
          k++
          continue
        }
        let closeRunEnd = k
        while (closeRunEnd < rawLine.length && rawLine[closeRunEnd] === '`')
          closeRunEnd++
        if (closeRunEnd - k === tickLen) {
          closeEnd = closeRunEnd
          break
        }
        k = closeRunEnd
      }
      if (closeEnd !== -1) {
        excluded.push([i + j, i + closeEnd])
        j = closeEnd
      }
      else {
        j = tickEnd
      }
    }

    i = lineEnd
  }

  if (fenceStart !== -1)
    excluded.push([fenceStart, md.length])

  excluded.sort((a, b) => a[0] - b[0])
  return { excluded, refLabels }
}
