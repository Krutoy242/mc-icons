#!/usr/bin/env node

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { defineCommand, runMain } from 'citty'
import { DEFAULT_REPO } from './api.js'
import { discordMode } from './discord.js'
import { bracketsSearch } from './searcher.js'

export interface CliOpts {
  treshold: number
  max: number
  repo: string
  modpack: string
  silent: boolean
  short: boolean
  discord: boolean
}

export function parseCliArgs(args: {
  treshold?: string
  max?: string
  repo: string
  modpack?: string
  silent?: boolean
  short: boolean
  discord: boolean
}): CliOpts {
  const parsedThreshold = args.treshold !== undefined && args.treshold !== '' ? Number(args.treshold) : 0
  const parsedMax = args.max !== undefined && args.max !== '' ? Number(args.max) : 64
  return {
    treshold: Number.isFinite(parsedThreshold) ? Math.max(0, parsedThreshold) : 0,
    max: Number.isFinite(parsedMax) ? Math.max(0, parsedMax) : 64,
    repo: args.repo,
    modpack: args.modpack ?? '',
    silent: !!args.silent,
    short: args.short,
    discord: args.discord,
  }
}

export const main = defineCommand({
  meta: {
    name: 'mc-icons',
    description: 'Parsing markdown file to replace item names into item icons.',
  },
  args: {
    input: {
      type: 'positional',
      required: false,
      description: 'input file to mutate',
    },
    treshold: {
      type: 'string',
      alias: ['t', 'threshold'],
      description: 'Levenshtein name mistake threshold',
      default: '0',
    },
    max: {
      type: 'string',
      alias: 'x',
      description: 'Maximum amount of icons in multiple results',
      default: '64',
    },
    repo: {
      type: 'string',
      alias: 'r',
      description: 'Repository to make short links to',
      default: DEFAULT_REPO,
    },
    modpack: {
      type: 'string',
      alias: 'm',
      description: 'Modpack shortand to filter icons, "e2ee" for example',
    },
    silent: {
      type: 'boolean',
      alias: 's',
      description: 'Do not any prompt',
    },
    short: {
      type: 'boolean',
      alias: 'o',
      description: 'Shorten long links with is.gd',
      default: true,
    },
    discord: {
      type: 'boolean',
      alias: 'd',
      description: 'Interactive picker for Discord ANSI icons',
      default: false,
    },
  },
  async run({ args }) {
    const opts = parseCliArgs(args)

    if (opts.discord) {
      await discordMode(opts)
      process.exit(0)
    }

    const filePath = args.input

    if (!filePath) {
      console.error(`File path must be provided`)
      process.exit(1)
    }
    if (!existsSync(filePath)) {
      console.error(`File ${filePath} doesn't exist`)
      process.exit(1)
    }

    await bracketsSearch(
      opts,
      readFileSync(filePath, 'utf8'),
      replaced => writeFileSync(filePath, replaced),
    )

    // The picker leaves ink's stdin listener behind, which would keep the
    // process alive after the work is done.
    process.exit(0)
  },
})

// Launch only when run directly; importing `main` (e.g. src/tool/gen-readme.ts
// renders its `--help`) must not start the CLI. `import.meta.main` needs Node ≥24.2.
if (import.meta.main)
  runMain(main)
