/**
 * Turning "this name means five different items" into something a human can
 * paste back into their text.
 *
 * Nothing here decides that a snippet works — {@link candidateSnippets} only
 * proposes, cheapest first, and the caller resolves each proposal through the
 * real pipeline and keeps the first that lands on the wanted item. That way a
 * printed suggestion is never a guess.
 */

import type { DictEntry } from './dict.js'
import { abbr } from './dict.js'
import { escapeRegExp, uniqBy } from './lib/fp.js'

/**
 * Order candidates the way someone reading them would expect: items actually
 * named like the capture first, then everything else in dictionary order.
 *
 * When several items carry the capture as their exact name, the looser matches
 * are dropped entirely — they only add noise to a choice between namesakes.
 */
export function rankCandidates(capture: string, entries: DictEntry[]): DictEntry[] {
  const trimmed = capture.trim()
  const low = trimmed.toLowerCase()
  const exact = entries.filter(r => r.name_low === low)
  const ranked = exact.length > 1 ? exact : [...entries]

  const rgx = new RegExp(escapeRegExp(trimmed), 'i')
  const score = (e: DictEntry) => (e.name_low === low ? 2 : rgx.test(e.name) ? 1 : 0)
  ranked.sort((a, b) => score(b) - score(a))
  return ranked
}

/**
 * Markdown snippets that could pin `capture` down to `target`, most readable
 * first. Text before options, because a better name beats a qualifier:
 *
 * 1. `[Full Name]` — when the item's own name is more specific than what was typed
 * 2. `[Full Name] (EU2)` — that name, then narrowed by mod
 * 3. `[capture] (EU2)` — the text as typed, narrowed by mod
 * 4. `[<mod:entry:meta>]` — the full id, which can always only mean one thing
 *
 * Options themselves go from most to least readable: mod abbreviation (skipped
 * when it is a single letter and says nothing), mod name, mod id, and finally
 * metadata — the only thing that separates namesakes inside one mod.
 */
export function* candidateSnippets(capture: string, target: DictEntry): Generator<string> {
  const modAbbr = abbr(target.modname)
  const options = uniqBy(
    [
      // A one-letter abbreviation (`Scannable` → `S`) tells the reader nothing
      modAbbr.length > 1 ? modAbbr : undefined,
      target.modname,
      target.source,
      target.meta || undefined,
    ].filter((o): o is string => !!o),
    o => o.toLowerCase(),
  )

  // The bare capture is what turned out ambiguous, so it is never proposed alone
  if (target.name_low !== capture.toLowerCase()) {
    yield `[${target.name}]`
    for (const option of options)
      yield `[${target.name}] (${option})`
  }

  for (const option of options)
    yield `[${capture}] (${option})`

  yield `[<${target.id}>]`
}
