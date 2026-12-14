import fs from 'node:fs'
import { resolve } from 'node:path'

import FastGlob from 'fast-glob'

import { Canvas, loadImage } from 'skia-canvas'
import { PROJECT_ROOT } from '../lib/projectRoot.js'
import { asset } from './assets.js'
import { getHash } from './images.js'
import { tree } from './tree.js'

const possibleToolTypes = {
  pickaxe: resolve(PROJECT_ROOT, 'i/minecraft/stone_pickaxe__0.png'),
  axe: resolve(PROJECT_ROOT, 'i/minecraft/stone_axe__0.png'),
  shears: resolve(PROJECT_ROOT, 'i/minecraft/shears__0.png'),
  shovel: resolve(PROJECT_ROOT, 'i/minecraft/stone_shovel__0.png'),
  jackhammer: resolve(PROJECT_ROOT, 'i/advancedrocketry/jackhammer__0.png'),
  scoop: resolve(PROJECT_ROOT, 'i/forestry/scoop__0.png'),
}

export async function generatePlaceholders(rootDir = PROJECT_ROOT) {
  for (let meta = 0; meta < 16; meta++) {
    for (const [entry, imagePath] of Object.entries(possibleToolTypes))
      await drawMiningLevel(imagePath, entry, meta, rootDir)
  }
  await registerPlaceholders(true, rootDir)
}

export async function registerPlaceholders(overwrite = false, rootDir = PROJECT_ROOT) {
  for (const imgPath of FastGlob.sync('i/placeholder/*.png', { cwd: rootDir })) {
    const [source, entry, meta, nbtHash] = imgPath.substring(2, imgPath.length - 4).split(/__|\/|\./)
    const parsedMeta = meta ? Number(meta) : undefined
    if (overwrite || !tree.get(source, entry, parsedMeta, nbtHash)) {
      tree.add({
        source,
        entry,
        meta: parsedMeta,
        nbtHash,
        imgHash: await getHash(resolve(rootDir, imgPath)),
      }, overwrite)
    }
    addName(entry, meta)
  }
}

export function addName(entry: string, meta?: string | number) {
  const id = `${entry}${meta !== undefined && meta !== '' ? `:${String(meta)}` : ''}`
  const fullId = `placeholder:${id}`
  const list = (asset.names[`Placeholder ${id}`] ??= [])
  if (!list.includes(fullId))
    list.push(fullId)
}

async function drawMiningLevel(
  imagePath: string,
  toolType: string,
  level: number,
  rootDir = PROJECT_ROOT,
) {
  const canvas = new Canvas(32, 32)
  const ctx = canvas.getContext('2d')

  // ctx.filter = 'contrast(1.4) sepia(1)'
  ctx.drawImage(await loadImage(imagePath), 0, 0, 32, 32)

  // Dim the icon
  ctx.globalCompositeOperation = 'source-atop'
  ctx.fillStyle = '#333D'
  ctx.fillRect(0, 0, 32, 32)
  ctx.globalCompositeOperation = 'source-over'

  ctx.strokeStyle = '#000'
  ctx.fillStyle = '#fff'

  ctx.font = 'bold 8pt Arial'
  ctx.textAlign = 'right'
  ctx.strokeText(String(level), 32, 30)
  ctx.fillText(String(level), 32, 30)

  ctx.stroke()
  ctx.fill()

  const outDir = resolve(rootDir, 'i/placeholder')
  fs.mkdirSync(outDir, { recursive: true })
  const imgPath = resolve(outDir, `${toolType}__${level}.png`)
  fs.writeFileSync(imgPath, await canvas.toBuffer('png'))
  return imgPath
}
