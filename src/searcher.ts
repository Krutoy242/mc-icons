/**
 * The CLI's shell around {@link McIcons.iconify}: a progress line, the
 * interactive picker for ambiguous names, and a report of what is still
 * unresolved. All the actual work happens in the library.
 */

import type { Resolution } from './api.js'
import type { CliOpts } from './cli.js'

import process from 'node:process'
import chalk from 'chalk'
import { describeCandidate, McIcons } from './api.js'
import { Unclear } from './unclear.js'

const write = (s = '.') => process.stdout.write(s)

export async function bracketsSearch(
  argv: CliOpts,
  md: string,
  replaceCB: (replaced: string) => void,
): Promise<void> {
  const icons = new McIcons({
    modpack: argv.modpack,
    treshold: argv.treshold,
    max: argv.max,
    maxCandidates: 4,
    onIndex: what => write(` ${what}...`),
  })

  write('Looking for Item names ')

  const { text, replaced, problems } = await icons.iconify(md, {
    repo: argv.repo,
    short: argv.short,
    ambiguity: new Unclear(argv),
    onProgress: () => write(),
  })

  console.log(' done')

  if (replaced) {
    console.log('found names: ', chalk.bold.yellow(replaced))
    replaceCB(text)
  }
  else {
    console.log('No replacables found.')
  }

  report(problems)
}

/**
 * What the picker could not settle — with the exact text that would. Printed
 * last so it survives on screen after the progress line.
 */
function report(problems: Resolution[]): void {
  if (!problems.length)
    return

  console.log(chalk.bgGrey.black('❌ left as text:'))
  for (const problem of problems) {
    const head = `  [${chalk.bgGreen.black(problem.capture)}]`
    if (problem.status !== 'ambiguous') {
      console.log(head)
      continue
    }
    console.log(`${head} — ${problem.via === 'fuzzy' ? 'did you mean' : 'write one of'}:`)
    for (const candidate of problem.candidates)
      console.log(chalk.gray(`      ${describeCandidate(candidate)}`))
  }
  console.log('')
}
