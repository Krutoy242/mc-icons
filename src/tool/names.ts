import type { NameMap } from 'mc-jeiexporter/build/NameMap'
import { getIcon } from '../getIcon.js'

import { asset } from './assets.js'

export function appendNames(nameMap: NameMap) {
  // Make a tree from all Item names
  Object.entries(nameMap).forEach(([k, v]) => {
    if (k === 'info')
      return
    const data = v as NameMap[keyof NameMap]
    const [source, entry, meta] = k.split(':')
    const snbt = data.tag ?? ''
    if (source === 'ore' || meta === '32767')
      return // Skip ores and wildcards

    const display = data.name.replace(/§./g, '')
    const fullId
      = [source, entry].join(':')
        + (meta || snbt ? `:${meta ?? 0}` : '')
        + (snbt ? `:${snbt}` : '')
    ;(asset.names[display] ??= []).push(fullId)
  })

  function getBase(fullId: string): Parameters<typeof getIcon>[0] {
    const [source, entry, meta, ...rest] = fullId.split(':')
    return [source, entry, meta, rest.join(':')]
  }

  function safeIcon(fullId: string): string | undefined {
    try {
      return getIcon(getBase(fullId))
    }
    catch {
      return undefined
    }
  }

  // Remove duplicates per distinct icon path, preferring vanilla `minecraft:*`
  Object.entries(asset.names).forEach(([name, items]) => {
    const seen = new Map<string, number>()
    const deduped: string[] = []
    for (const item of items) {
      const path = safeIcon(item)
      if (path === undefined) {
        deduped.push(item)
        continue
      }
      const prevIdx = seen.get(path)
      if (prevIdx === undefined) {
        seen.set(path, deduped.length)
        deduped.push(item)
      }
      else if (item.startsWith('minecraft:') && !deduped[prevIdx].startsWith('minecraft:')) {
        deduped[prevIdx] = item
      }
    }
    asset.names[name] = deduped
  })
}
