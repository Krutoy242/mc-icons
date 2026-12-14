import { unlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import fast_glob from 'fast-glob'
import { callInChunks } from '../lib/chunk.js'
import { PROJECT_ROOT } from '../lib/projectRoot.js'

export default async function prune(rootDir = PROJECT_ROOT) {
  const dirs = fast_glob.sync('i/*', { onlyDirectories: true, cwd: rootDir })

  console.log('Total Directories:', dirs.length)

  for (const dir of dirs) {
    const allImages = fast_glob.sync(`${dir}/*.png`, { cwd: rootDir })
    // console.log('  In folder', dir, '-', allImages.length)

    const map = new Map<string, string[]>()
    for (const imagePath of allImages) {
      const match = imagePath.match(/i\/(?<id>[^/]+\/.+?__\d+)__(?<nbtHash>[a-z\d]+).png/)
      if (!match)
        continue
      const { id } = match.groups as Record<string, string>
      if (id === 'forge/bucketfilled__0')
        continue
      map.set(id, (map.get(id) ?? []).concat([imagePath]))
    }

    const removeTreshold = 1000

    await callInChunks(
      [...map].filter(([,paths]) => paths.length >= removeTreshold),
      ([,paths]) => Promise.all(paths.map(f => unlink(resolve(rootDir, f)))),
    )
  }
}

// Launch file
if (import.meta.main) {
  (async () => {
    await prune()
    process.exit(0)
  })()
}
