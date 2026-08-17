import type { DictEntry } from './dict.js'
import type { RgxExecIconMatch } from './iconizeMatch.js'

/**
 * Which strategy produced a set of candidates. `fuzzy` means the text matched
 * nothing and these are merely the nearest names — worth saying out loud, since
 * "could mean any of these" and "did you mean" are different messages.
 */
export type MatchStage = 'id' | 'name' | 'trie' | 'fuzzy'

/**
 * What to do when a capture matches more than one item.
 *
 * The CLI shows an interactive picker (`src/unclear.ts`); a library consumer
 * collects the candidates instead and reports them back to its user. Matching
 * itself knows nothing about which of the two it is talking to.
 */
export interface AmbiguityResolver {
  /**
   * @param capture Raw text inside the brackets, modifiers included.
   * @param candidates Ranked, always more than one.
   * @param match Where in the document this capture sits.
   * @param stage Which strategy found the candidates.
   * @returns The chosen item, or `undefined` to leave the capture untouched.
   */
  pick: (
    capture: string,
    candidates: DictEntry[],
    match: RgxExecIconMatch,
    stage: MatchStage,
  ) => Promise<DictEntry | undefined>
}

/** Answers "no idea" and forgets — for lookups whose answer must be unambiguous. */
export const skipAmbiguity: AmbiguityResolver = {
  async pick() {
    return undefined
  },
}

/**
 * Remembers what it was asked, then lets `inner` answer. Wrapping any resolver
 * in one of these is how a caller gets both the decision and the candidates it
 * was made from — a report of what was left unresolved needs the latter.
 */
export class Collector implements AmbiguityResolver {
  candidates: DictEntry[] = []
  stage: MatchStage = 'name'

  constructor(private inner: AmbiguityResolver = skipAmbiguity) {}

  async pick(
    capture: string,
    candidates: DictEntry[],
    match: RgxExecIconMatch,
    stage: MatchStage,
  ): Promise<DictEntry | undefined> {
    this.candidates = candidates
    this.stage = stage
    return this.inner.pick(capture, candidates, match, stage)
  }
}
