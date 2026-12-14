import { asset } from './assets.js'

export const tree = {
  get(
    source: string,
    entry: string,
    meta?: number | string,
    nbtHash?: string,
  ): string | undefined {
    return asset.items[source]?.[entry]?.[
      !meta || meta === '32767' ? 0 : meta
    ]?.[nbtHash || '']
  },

  /**
   * Add new item entry to tree
   * @returns previous imgHash if item already existed
   */
  add(
    item: {
      source: string
      entry: string
      meta?: number
      nbtHash?: string
      imgHash: string
    },
    overwrite = false,
  ): string | undefined {
    let { source, entry, meta, nbtHash } = item
    meta ??= 0
    nbtHash ??= ''

    const imgHash = asset.items[source]?.[entry]?.[meta]?.[nbtHash]
    if (imgHash && !overwrite) {
      return imgHash
    // eslint-disable-next-line style/max-statements-per-line
    }(((asset.items[source] ??= {})[entry] ??= {})[meta] ??= {})[nbtHash]
      = item.imgHash
    return imgHash
  },
}
