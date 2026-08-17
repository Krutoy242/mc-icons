import type { AmbiguityResolver } from './ambiguity.js'
import type { CliOpts } from './cli.js'
import type { DictEntry } from './dict.js'
import type { RgxExecIconMatch } from './iconizeMatch.js'
import type { PickerOption } from './picker/index.js'

import { resolve } from 'node:path'
import chalk from 'chalk'
import { iconOf } from './dict.js'
import { countBy, uniqBy } from './lib/fp.js'
import { PROJECT_ROOT } from './lib/projectRoot.js'
import { pick } from './picker/index.js'

function linesOfMatch(match: RgxExecIconMatch, lines = 0): string {
  let k = lines
  let start = match.index
  while (start-- && (match.input[start] !== '\n' || k--));

  k = lines
  let end = match.index
  while (match.input.length > ++end && (match.input[end] !== '\n' || k--));

  return ` in line:\n${chalk.gray(match.input.substring(start, end))}`
}

function isRemote(repo: string): boolean {
  return /^https?:\/\//i.test(repo)
}

function imagePathFor(argv: CliOpts, d: DictEntry): string | undefined {
  const rel = iconOf(d)
  if (!rel)
    return undefined
  // The picker shows a local PNG preview. `repo` is the link prefix written
  // into the output file, which is usually a remote URL — useless for sharp.
  // When it's remote, fall back to the bundled `i/` icon directory.
  const base = isRemote(argv.repo)
    ? resolve(PROJECT_ROOT, 'i')
    : resolve(PROJECT_ROOT, argv.repo)
  return resolve(base, `${rel}.png`)
}

function buildOption(argv: CliOpts, d: DictEntry): PickerOption {
  return {
    name: d.name,
    modname: d.modname,
    caption: `${d.source}:${d.entry}:${d.meta || 0}`,
    footnote: d.sNbt
      ? (d.sNbt.length > 50 ? `${d.sNbt.substring(0, 49)}…` : d.sNbt)
      : undefined,
    imagePath: imagePathFor(argv, d),
  }
}

/**
 * Asks the human, with pictures. The CLI's {@link AmbiguityResolver} — saying
 * nothing is a valid answer, and `src/searcher.ts` reports whatever was left.
 */
export class Unclear implements AmbiguityResolver {
  constructor(private argv: CliOpts) {}

  async pick(
    capture: string,
    candidates: DictEntry[],
    match: RgxExecIconMatch,
  ): Promise<DictEntry | undefined> {
    if (this.argv.silent)
      return

    const is_allItemsHasUniqNames
      = candidates.length === uniqBy(candidates, o => o.name).length

    const is_allModsAreDifferent = Object.values(
      countBy(candidates, o => o.source),
    ).every(v => v === 1)

    const is_sameMod_metasDifferent
      = uniqBy(candidates, o => o.source).length === 1
        && Object.values(
          countBy(candidates, o => o.meta),
        ).every(v => v === 1)

    const inLine = linesOfMatch(match)
    const captureTag = chalk.bgGreen.black(` ${capture} `)

    let prompt: string
    if (is_allItemsHasUniqNames)
      prompt = `Select full name of [${captureTag}]${inLine}`
    else if (is_allModsAreDifferent)
      prompt = `Select ${chalk.bgRgb(0, 98, 143).black(' mod ')} for [${captureTag}]${inLine}`
    else if (is_sameMod_metasDifferent)
      prompt = `Select ${chalk.bgCyan.black(' meta ')} of [${captureTag}]${inLine}`
    else
      prompt = `Have no clue what you looking for [${captureTag}]${inLine}\nSelect Any variant:`

    const options = candidates.map(d => buildOption(this.argv, d))
    const idx = await pick({ prompt, options })
    if (idx === undefined)
      return undefined
    return candidates[idx]
  }
}
