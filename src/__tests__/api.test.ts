import { describe, expect, it } from 'vitest'
import { describeCandidate, McIcons } from '../api.js'
import { abbr } from '../dict.js'
import { candidateSnippets, rankCandidates } from '../suggest.js'

// The library API is what git hooks and other tools consume: no CLI, no
// prompts, no network. Its promise is that every suggested snippet resolves
// back to the item it was suggested for — that is what these tests pin down.

const icons = new McIcons({ modpack: 'e2ee', treshold: 2 })

describe('mcIcons.resolve', () => {
  it('resolves an unambiguous name', async () => {
    const res = await icons.resolve('Beacon')
    expect(res.status).toBe('resolved')
    if (res.status !== 'resolved')
      return
    expect(res.items[0].id).toBe('minecraft:beacon:0')
    expect(res.items[0].icon).toBe('minecraft/beacon__0')
    expect(res.items[0].modname).toBe('Minecraft')
  })

  it('resolves a bracketed capture with a mod option', async () => {
    const res = await icons.resolve('[Scanner] (EU2)')
    expect(res.status).toBe('resolved')
    if (res.status === 'resolved')
      expect(res.items[0].id).toBe('extrautils2:scanner:0')
  })

  it('resolves a full id capture', async () => {
    const res = await icons.resolve('[<minecraft:coal:1>]')
    expect(res.status).toBe('resolved')
    if (res.status === 'resolved')
      expect(res.items[0].name).toBe('Charcoal')
  })

  it('reports every mod a shared name could mean', async () => {
    const res = await icons.resolve('Scanner')
    expect(res.status).toBe('ambiguous')
    if (res.status !== 'ambiguous')
      return

    // Same name in four mods — the point of the whole feature
    expect(res.candidates.length).toBeGreaterThan(2)
    expect(res.candidates.map(c => c.modname)).toContain('Extra Utilities 2')
    expect(new Set(res.candidates.map(c => c.snippet)).size)
      .toBe(res.candidates.length)
  })

  it('suggests the mod name when its abbreviation is a single letter', async () => {
    const res = await icons.resolve('Scanner')
    if (res.status !== 'ambiguous')
      throw new Error('expected ambiguous')

    const scannable = res.candidates.find(c => c.id.startsWith('scannable:'))
    expect(scannable?.snippet).toBe('[Scanner] (Scannable)')
  })

  it('every suggested snippet resolves back to its own item', async () => {
    for (const query of ['Scanner', 'Wall', 'Plate', 'Casing']) {
      const res = await icons.resolve(query)
      if (res.status !== 'ambiguous')
        continue
      for (const candidate of res.candidates) {
        const back = await icons.resolve(candidate.snippet)
        expect(back.status, `${candidate.snippet} → ${back.status}`).toBe('resolved')
        if (back.status === 'resolved')
          expect(back.items.map(i => i.id)).toEqual([candidate.id])
      }
    }
  }, 60_000)

  it('separates namesakes from near misses', async () => {
    const namesakes = await icons.resolve('Scanner')
    expect(namesakes.status === 'ambiguous' && namesakes.via).toBe('name')

    // A typo matches nothing, so its candidates are only the nearest names —
    // and the best of them is the correctly spelled item, not the typo + a mod
    const typo = await icons.resolve('Scannner')
    expect(typo.status === 'ambiguous' && typo.via).toBe('fuzzy')
    if (typo.status === 'ambiguous')
      expect(typo.candidates[0].snippet).toBe('[Scanner] (EU2)')
  }, 30_000)

  it('says unknown when nothing matches at all', async () => {
    const bare = new McIcons({ modpack: 'e2ee' })
    const res = await bare.resolve('[x]')
    expect(res.status).toBe('unknown')
  })

  it('scans a whole markdown text', async () => {
    const res = await icons.scan('fix: make [Beacon] and [Charcoal] cheaper')
    expect(res.map(r => r.status)).toEqual(['resolved', 'resolved'])
  })
})

describe('mcIcons.iconify', () => {
  it('replaces a resolved capture with its icon link', async () => {
    const res = await icons.iconify('fix: make [Beacon] cheaper', { repo: 'i/' })
    expect(res.text).toBe('fix: make ![](i/minecraft/beacon__0.png "Beacon") cheaper')
    expect(res.replaced).toBe(1)
    expect(res.problems).toEqual([])
  })

  it('leaves an ambiguous capture alone and reports how to fix it', async () => {
    const res = await icons.iconify('feat: [Scanner] is craftable', { repo: 'i/' })
    expect(res.text).toBe('feat: [Scanner] is craftable')
    expect(res.replaced).toBe(0)
    expect(res.problems).toHaveLength(1)
    const [problem] = res.problems
    expect(problem.status).toBe('ambiguous')
    if (problem.status !== 'ambiguous')
      return

    expect(problem.candidates.map(c => c.snippet)).toContain('[Scanner] (EU2)')
    // An abbreviation alone is a riddle, so the mod's full name comes with it
    const eu2 = problem.candidates.find(c => c.snippet === '[Scanner] (EU2)')!
    expect(describeCandidate(eu2)).toBe('[Scanner] (EU2)  — Extra Utilities 2')
  })

  it('does not let a shorter capture eat the head of a longer one', async () => {
    // `[Beacon]` is a substring of `[Beacon] (0)`: replaced in the wrong order,
    // it eats the head of the longer capture and leaves a stray ` (0)` behind
    const res = await icons.iconify('[Beacon] (0) and [Beacon]', { repo: 'i/' })
    const icon = '![](i/minecraft/beacon__0.png "Beacon")'
    expect(res.text).toBe(`${icon} and ${icon}`)
    expect(res.replaced).toBe(2)
  })

  it('asks the given resolver to settle an ambiguity', async () => {
    const res = await icons.iconify('[Scanner]', {
      repo: 'i/',
      ambiguity: { pick: async (_capture, candidates) => candidates[0] },
    })
    expect(res.problems).toEqual([])
    expect(res.text).toMatch(/^!\[\]\(i\/\S+\.png "\w/)
  })
})

describe('suggest', () => {
  it('abbreviates mod names by their capitals', () => {
    expect(abbr('Extra Utilities 2')).toBe('EU2')
    expect(abbr('Actually Additions')).toBe('AA')
    expect(abbr('Scannable')).toBe('S')
  })

  it('drops loose matches when several items carry the exact name', () => {
    const entry = (name: string, id: string) => ({
      name,
      name_low: name.toLowerCase(),
      id,
      source: id.split(':')[0],
      entry: id.split(':')[1],
      meta: '0',
      sNbt: '',
      modname: id.split(':')[0],
      modAbbr: id.split(':')[0],
    })
    const ranked = rankCandidates('Scanner', [
      entry('Ore Scanner', 'ar:orescanner:0'),
      entry('Scanner', 'a:scanner:0'),
      entry('Scanner', 'b:scanner:0'),
    ])
    expect(ranked.map(e => e.id)).toEqual(['a:scanner:0', 'b:scanner:0'])
  })

  it('offers the full id as a last resort', () => {
    const target = {
      name: 'Scanner',
      name_low: 'scanner',
      id: 'extrautils2:scanner:0',
      source: 'extrautils2',
      entry: 'scanner',
      meta: '0',
      sNbt: '',
      modname: 'Extra Utilities 2',
      modAbbr: 'eu2',
    }
    const snippets = [...candidateSnippets('Scanner', target)]
    expect(snippets[0]).toBe('[Scanner] (EU2)')
    expect(snippets.at(-1)).toBe('[<extrautils2:scanner:0>]')
  })
})
