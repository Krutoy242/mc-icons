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
   * order. Markdown's own brackets — task lists, GitHub alerts — never surface.
   */
  static* matches(md: string): Generator<RgxExecIconMatch> {
    for (const match of md.matchAll(capture_rgx)) {
      if (isItemCapture(match.groups?.capture ?? ''))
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
   * @example Capture by full id `<mod:name:meta:{nbt}>` | [<tconstruct:large_plate:0:{Material:"fierymetal"}>] => tconstruct/large_plate__0__b1173263 ; [<minecraft:coal:1>] => minecraft/coal__1__89b8507a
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
