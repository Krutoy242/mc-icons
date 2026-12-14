import type { ItemIcon } from 'mc-iexporter-iterator'
import type { ImageBase } from './images.js'

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import chalk from 'chalk'
import { defineCommand, runMain } from 'citty'
import fast_glob from 'fast-glob'
import iconIterator from 'mc-iexporter-iterator'

import getNameMap, { iTypePrefix } from 'mc-jeiexporter/build/NameMap.js'
import { PROJECT_ROOT } from '../lib/projectRoot.js'
import { asset, saveAssets } from './assets.js'
import { appendImage, beginRun, endRun, grabImages, initOld, resetOldPathHash } from './images.js'
import { parseJEIEFiles } from './jeie.js'
import { category } from './log.js'
import { appendNames } from './names.js'
import { addNbt } from './nbt.js'
import { generatePlaceholders, registerPlaceholders } from './placeholder.js'
import { reportStage } from './progress.js'

export interface PreparseArgs {
  mc: string
  modpack: string
  icons?: string
  overwrite: boolean
}

const main = defineCommand({
  meta: {
    name: 'preparse',
    description: 'Grab icons from a Minecraft instance and build the asset database.',
  },
  args: {
    mc: {
      type: 'string',
      alias: 'm',
      description: 'Path to minecraft folder',
      required: true,
    },
    modpack: {
      type: 'string',
      alias: 'p',
      description: 'Modpack short ID',
      required: true,
    },
    icons: {
      type: 'string',
      alias: 'i',
      description: 'Path to folder with icons from E2E-E-icons tool',
    },
    overwrite: {
      type: 'boolean',
      alias: 'o',
      description: 'Should overwrite .png files?',
      default: true,
    },
  },
  run: ({ args }) => init(args as unknown as PreparseArgs),
})

// Only run the CLI when invoked directly (`tsx src/tool/preparse.ts …`).
// `src/tool/data.ts` imports `init` and must not trigger `runMain`.
if (import.meta.main)
  runMain(main)

// mc-jeiexporter hard-throws on any JEIE ingredient type missing from its
// `iTypePrefix` table. Mod class paths drift between versions (e.g. Requious'
// Energy gained a `com.bordlistian.` prefix), so remap unknown types onto a
// known one by suffix match, dropping anything truly unrecognized.
function sanitizeNameMap(jsonTxt: string, log: (msg: string) => void): string {
  const json: Record<string, Record<string, unknown>> = JSON.parse(jsonTxt)
  const known = Object.keys(iTypePrefix)
  const out: Record<string, Record<string, unknown>> = {}
  for (const [itype, vis] of Object.entries(json)) {
    if (itype in iTypePrefix) {
      out[itype] = { ...out[itype], ...vis }
      continue
    }
    const match = known.find(k => k && itype.endsWith(k))
    if (match) {
      log(`Remapping JEIE iType ${itype} -> ${match}`)
      out[match] = { ...out[match], ...vis }
    }
    else {
      log(`Skipping unknown JEIE iType: ${itype}`)
    }
  }
  return JSON.stringify(out)
}

export function parseModlistJson(raw: string): Record<string, { modId: string, name: string }> {
  return JSON.parse(raw.replace(/^\uFEFF/, '')) as Record<string, { modId: string, name: string }>
}

export async function init(argv: PreparseArgs) {
  let log = category('Preparation')
  let stageStart = performance.now()
  beginRun()
  try {
    if (argv.overwrite) {
      resetOldPathHash()
      log('Generating placeholders...')
      await generatePlaceholders()
      reportStage(log, 'Preparation', stageStart, { placeholders: 16 * 6 })
    }
    else {
      const label = 'Skipping overwriting, init present icons...'
      log(label)
      await registerPlaceholders()
      await initOld((current, total, skipped) => log(
        `${label}\n${chalk.green(current)} / ${chalk.hex('#007700')(total)} ${chalk.gray('skipped:')} ${chalk.hex('#888888')(skipped)}`,
      ))
      reportStage(log, 'Preparation', stageStart, { images: Object.keys(asset.images).length })
    }

    log = category('JEIExporter')
    stageStart = performance.now()
    log('Open JEIExporter nameMap.json...')
    const nameMap = getNameMap(
      sanitizeNameMap(readFileSync(join(argv.mc, '/exports/nameMap.json'), 'utf8'), log),
    )

    log('Generating nbt hash map...')
    Object.entries(nameMap).forEach(([id, nameData]) => {
      if (id === 'info')
        return
      const [_source, _name, _meta, nbtHash] = id.split(':')
      const sNbt: string = (nameData as any)?.tag
      addNbt(nbtHash, sNbt)
    })

    log('Grabbing icons from places...')

    // Manually Predefined images
    await Promise.all(
      fast_glob.sync('*.png', { cwd: resolve(PROJECT_ROOT, 'i/placeholder') })
        .map(file => appendImage(resolve(PROJECT_ROOT, 'i/placeholder', file))),
    )

    let skipped = 0
    let copied = 0
    let processed = 0

    // Pure counter: the live per-file rendering is now owned by the progress bar
    // inside `grabImages` (they'd otherwise fight over the same log region).
    // These running totals feed the per-stage timing reports.
    function logFileAdd(isAdded: boolean, _wholeLength: number, _base: ImageBase) {
      processed++
      copied += Number(isAdded)
      skipped += Number(!isAdded)
    }

    await parseJEIEFiles([
      ['item'],
      ['thaumcraft.api.aspects.AspectList', 'aspect'],
      ['lach_01298.qmd.particle.ParticleStack', 'particle', /^particle__/],
      ['mekanism.api.gas.GasStack', 'gas', /^gas__/],
      ['fluid', 'fluid'],
    ], argv.mc, logFileAdd, log)
    reportStage(log, 'JEIExporter', stageStart, { processed, copied, skipped })

    if (argv.icons) {
      log = category('Icon Exporter')
      stageStart = performance.now()
      log('Getting array...')
      processed = 0
      const iconExporter: ItemIcon[] = []
      // const maxIter = 1000
      // @ts-expect-error module
      for (const o of ((iconIterator.default ?? iconIterator) as typeof iconIterator)(
        join(argv.mc, argv.icons),
      )) {
        iconExporter.push(o)
        if (o.sNbt && o.sNbt !== '{}')
          addNbt(o.hash, o.sNbt)
      // if (--maxIter <= 0) break
      }
      await grabImages(
        iconExporter,
        icon => ({
          ...icon,
          source: icon.namespace,
          entry: icon.name,
          fileName: `${icon.fileName}.png`,
        }),
        logFileAdd,
        { log, label: 'Icon Exporter' },
      )
      reportStage(log, 'Icon Exporter', stageStart, { icons: iconExporter.length, processed })
    }

    log = category('Export')
    stageStart = performance.now()
    log('Generating item names ...')
    appendNames(nameMap)

    log('Generating mod names ...')
    const modlist = join(argv.mc, 'config/crash_assistant/modlist.json')
    if (existsSync(modlist)) {
      const modlistData = parseModlistJson(readFileSync(modlist, 'utf8'))
      const modNames: Record<string, string> = {}
      for (const entry of Object.values(modlistData)) {
        if (entry.modId && entry.name)
          modNames[entry.modId] = entry.name
      }

      for (const [id, name] of Object.entries(modNames)) {
        asset.mods[id] = name
      }

      log('Generating modpacks data')
      asset.modpacks[argv.modpack] = Object.keys(modNames)
        .filter(k => asset.items[k] && Object.keys(asset.items[k]).length)
        .sort()
    }
    else {
      log(`Skipping mod names & modpacks: ${modlist} not found`)
    }

    await saveAssets(log)

    reportStage(log, 'Export', stageStart, {
      names: Object.keys(asset.names).length,
      mods: Object.keys(asset.mods).length,
    })
  }
  finally {
    endRun()
  }
}
