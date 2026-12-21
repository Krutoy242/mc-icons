import type { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { parseArgs } from 'citty'
import { render, Text } from 'ink'
import React from 'react'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'
import { McIcons } from '../api.js'
import { AssetEx } from '../assetEx.js'
import { parseCliArgs } from '../cli.js'
import { abbr, makeEntry } from '../dict.js'
import { Engine } from '../engine.js'
import { capture_rgx, iconizeMatch } from '../iconizeMatch.js'
import { FuzzyResolver, linearResolve } from '../lib/fuzzy.js'
import isgd from '../lib/isgd.js'
import { PROJECT_ROOT } from '../lib/projectRoot.js'
import { CompactRow } from '../picker/CompactRow.js'
import { computeLayout } from '../picker/layout.js'
import { Picker } from '../picker/Picker.js'
import { useGridNavigation } from '../picker/useGridNavigation.js'
import { asset } from '../tool/assets.js'
import { main as dataMain } from '../tool/data.js'
import { computeStoreDigest, getHashCacheDb } from '../tool/db.js'
import { appendImage, beginRun, endRun, flushHashCache, getHash, grabImages, initOld, resetOldPathHash } from '../tool/images.js'
import { appendNames } from '../tool/names.js'
import { addName, generatePlaceholders, registerPlaceholders } from '../tool/placeholder.js'
import { parseModlistJson } from '../tool/preparse.js'
import prune from '../tool/prune.js'
import { tree } from '../tool/tree.js'
import { Unclear } from '../unclear.js'

const { capturedPrompts } = vi.hoisted(() => ({
  capturedPrompts: [] as string[],
}))

vi.mock('../picker/index.js', () => ({
  pick: async (opts: { prompt: string }) => {
    capturedPrompts.push(opts.prompt)
    return undefined
  },
}))

function makeFakeTtyStdin() {
  const s = new PassThrough() as PassThrough & {
    isTTY: boolean
    setRawMode: (mode: boolean) => typeof s
    ref: () => typeof s
    unref: () => typeof s
  }
  s.isTTY = true
  s.setRawMode = () => s
  s.ref = () => s
  s.unref = () => s
  return s
}

function makeFakeStdout(columns = 80, rows = 24) {
  const s = new PassThrough() as PassThrough & {
    isTTY: boolean
    columns: number
    rows: number
  }
  s.isTTY = true
  s.columns = columns
  s.rows = rows
  return s
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1B\[[0-9;?]*[a-z]/gi, '')
}

describe('regressions', () => {
  const icons = new McIcons({ modpack: 'e2ee', treshold: 2 })

  // 1. Fuzzy search cutoff, empty dict, negative limits, and max=0 behavior
  it('returns unknown (not 64 unrelated fuzzy items) for nonexistent item names', async () => {
    const missing = await icons.resolve('ZZZNonExistentItemZZZ')
    expect(missing.status).toBe('unknown')
  })

  it('linearResolve returns empty array without throwing on an empty dictionary', () => {
    expect(linearResolve([], 'Beacon', 2, 64)).toEqual([])
  })

  it('fuzzyResolver still finds a unique distance-2 threshold match when max is 0', () => {
    const dict = [makeEntry('Beacon', 'minecraft:beacon:0')]
    const resolver = new FuzzyResolver(dict)
    expect(resolver.resolve('Beac', 2, 0).map(h => h.name)).toEqual(['Beacon'])
  })

  it('fuzzyResolver and linearResolve clamp negative or NaN limits and match on short exact query with max=0', () => {
    const dict = [makeEntry('Ax', 'minecraft:ax:0'), makeEntry('Ay', 'minecraft:ay:0')]
    const resolver = new FuzzyResolver(dict)
    expect(resolver.resolve('Az', 0, -1)).toEqual([])
    expect(linearResolve(dict, 'Az', 0, -1)).toEqual([])
    expect(resolver.resolve('Az', Number.NaN, Number.NaN)).toEqual([])
    expect(linearResolve(dict, 'Az', Number.NaN, Number.NaN)).toEqual([])
    expect(resolver.resolve('Ax', 0, 0).map(h => h.name)).toEqual(['Ax'])
  })

  it('iconizeMatch prefers vanilla minecraft over earlier mods sharing the same icon path', async () => {
    const match = [...'[Furnace]'.matchAll(capture_rgx)][0] as any
    // Both `minecraft:furnace:0` and `libvulpes:coalgenerator:0` share `minecraft/furnace__0`.
    const lib = makeEntry('Furnace', 'libvulpes:coalgenerator:0')
    const mc = makeEntry('Furnace', 'minecraft:furnace:0')
    const resolved = await iconizeMatch(match, {
      byName: () => [lib, mc],
      byCommandString: () => undefined,
      trieSearch: () => [],
      fuzzy: () => [],
      ambiguity: { pick: async () => undefined },
    })
    expect(resolved?.map(e => e.id)).toEqual(['minecraft:furnace:0'])
  })

  // 2. iconizeMatch option & modifier handling when Minecraft has a single exact match
  it('does not ignore (option) mod filter when Minecraft has a single exact match', async () => {
    const missingMod = await icons.resolve('[Beacon] (nonexistentmod)')
    expect(missingMod.status).toBe('unknown')
  })

  it('does not ignore (option) numeric meta filter when Minecraft has a single exact match', async () => {
    const wrongMeta = await icons.resolve('[Beacon] (999)')
    expect(wrongMeta.status).toBe('unknown')
  })

  it('does not ignore (every) when Minecraft has a single exact match', async () => {
    const res = await icons.resolve('[Glass (every)]')
    expect(res.status).toBe('resolved')
    if (res.status === 'resolved')
      expect(res.items.length).toBeGreaterThan(1)
  })

  // 3. (Any) modifier on empty candidates
  it('does not throw TypeError on [Scanner (any)] (nonexistentmod)', async () => {
    const res = await icons.resolve('[Scanner (any)] (nonexistentmod)')
    expect(res.status).toBe('unknown')
  })

  // 4. iconify span-based replacement
  it('does not corrupt an earlier [Beacon](url) link when replacing a later [Beacon]', async () => {
    const res = await icons.iconify('See [Beacon](https://example.com) and [Beacon]', { repo: 'i/' })
    expect(res.text).toBe('See [Beacon](https://example.com) and ![](i/minecraft/beacon__0.png "Beacon")')
  })

  it('replaces the picked occurrence when an earlier identical capture was skipped', async () => {
    let calls = 0
    const res = await icons.iconify('first [Scanner] and second [Scanner]', {
      repo: 'i/',
      ambiguity: {
        pick: async (_c, candidates) => (++calls === 1 ? undefined : candidates[0]),
      },
    })
    expect(res.text.startsWith('first [Scanner] and second ![')).toBe(true)
  })

  // 5. capture_rgx with SNBT array brackets [...]
  it('resolves full-id captures containing NBT array brackets', async () => {
    const fullId = 'minecraft:enchanted_book:0:{StoredEnchantments:[{id:9s,lvl:1s}]}'
    const res = await icons.resolve(`[<${fullId}>]`)
    expect(res.status).toBe('resolved')
    if (res.status === 'resolved')
      expect(res.items[0].id).toBe(fullId)
  })

  // 6. Markdown exclusions, prose colons, longer fences, inline code overlaps, and ref links
  it('does not treat parenthetical prose on the next line as a mod option', () => {
    const matches = [...'Fixed [Beacon]\n(see #42)'.matchAll(capture_rgx)]
    expect(matches[0]?.groups?.option).toBeUndefined()
  })

  it('does not treat HTML version tags like <h2>[1.3.0]</h2> as item captures', async () => {
    const res = await icons.iconify('<div><h2>[1.3.0]</h2></div>', { repo: 'i/' })
    expect(res.problems).toEqual([])
  })

  it('keeps valid item captures followed by a colon in normal prose including line start', async () => {
    const res = await icons.iconify(
      'Changes to [Beacon]: cheaper recipe\n[Beacon]: now requires [Diamond]\n[Beacon]: removed\n[Beacon]: disabled (see #42)\n[Diamond]: 1.5\n[ref]: https://example.com\n[rel]: ./docs/guide.md',
      { repo: 'i/' },
    )
    expect(res.replaced).toBe(6)
    expect(res.text).toContain('![](i/minecraft/beacon__0.png "Beacon"): now requires ![](i/minecraft/diamond__0.png "Diamond")')
    expect(res.text).toContain('![](i/minecraft/beacon__0.png "Beacon"): removed')
    expect(res.text).toContain('![](i/minecraft/beacon__0.png "Beacon"): disabled (see #42)')
    expect(res.text).toContain('![](i/minecraft/diamond__0.png "Diamond"): 1.5')
    expect(res.text).toContain('[ref]: https://example.com')
    expect(res.text).toContain('[rel]: ./docs/guide.md')
  })

  it('does not match item brackets inside inline code, fenced code blocks, longer closing fences, or reference links', async () => {
    const md = [
      'Use `[Beacon]` or [Beacon][ref] or [1.3.0][ref]',
      'Overlap [Beacon] (`foo`)',
      '```md',
      '[Beacon]',
      '````',
      '[Beacon]',
      '[ref]: https://example.com',
    ].join('\n')
    const res = await icons.iconify(md, { repo: 'i/' })
    // `[Beacon] (`foo`)` overlaps the inline code span so it is skipped; only the trailing `[Beacon]` is replaced.
    expect(res.replaced).toBe(1)
    expect(res.problems).toEqual([])
    expect(res.text).toContain('Use `[Beacon]` or [Beacon][ref] or [1.3.0][ref]')
    expect(res.text).toContain('Overlap [Beacon] (`foo`)')
    expect(res.text).toContain('````\n![](i/minecraft/beacon__0.png "Beacon")')
  })

  it('closes a 3-backtick fence properly when closed by 4 backticks', () => {
    const matches = [...'```\n[Stone]\n````\n[Beacon]'.matchAll(capture_rgx)]
    const yielded = [...Engine.matches('```\n[Stone]\n````\n[Beacon]')].map(m => m.groups.capture)
    expect(matches.length).toBe(2)
    expect(yielded).toEqual(['Beacon'])
  })

  // 7. Bare queries with brackets, rejected bracketed forms, snippetFor round-trip, and exact-name ranking
  it('resolves bare queries containing or starting with brackets without letting rejected bracket forms fall back', async () => {
    const mid = await icons.resolve('Beacon [missing]')
    expect(mid.capture).toBe('Beacon [missing]')
    const lead = await icons.resolve('[Alpha] Beta')
    expect(lead.capture).toBe('[Alpha] Beta')

    for (const rejected of ['[]', '[Beacon](https://example.com)', '[x] (minecraft)', '[!WARNING] (mod)']) {
      const res = await icons.resolve(rejected)
      expect(res.status, rejected).toBe('unknown')
    }
  })

  it('snippetFor falls back to full id when display name contains closing bracket', async () => {
    const target = makeEntry('Foo [Bar]', 'minecraft:stone:0')
    const custom = new McIcons({ modpack: 'e2ee' })
    const snippet = await (custom as any).snippetFor('Foo', target)
    expect(snippet).toBe('[<minecraft:stone:0>]')
  })

  it('ranks exact-name matches first even when rawCapture has surrounding spaces', async () => {
    const fakeEntry = (name: string, id: string) => makeEntry(name, id)
    const received: string[] = []
    const match = [...'[ Scanner ]'.matchAll(capture_rgx)][0] as any
    await iconizeMatch(match, {
      byName: () => [],
      byCommandString: () => undefined,
      trieSearch: () => [
        fakeEntry('Ore Scanner', 'minecraft:stone:0'),
        fakeEntry('Scanner', 'minecraft:beacon:0'),
      ],
      fuzzy: () => [],
      ambiguity: {
        pick: async (_c, candidates) => {
          received.push(...candidates.map(c => c.name))
          return candidates[0]
        },
      },
    })
    expect(received[0]).toBe('Scanner')
  })

  // 8. Same-image dedup preserves iconless entries & iconify reports iconless items
  it('does not collapse multiple iconless entries into a single resolved hit', async () => {
    const fakeEntry = (id: string) => makeEntry('Ghost', id)
    const pick = vi.fn(async () => undefined)
    const match = [...'[Ghost]'.matchAll(capture_rgx)][0] as any
    await iconizeMatch(match, {
      byName: () => [fakeEntry('fakemod_nonexistent:a:0'), fakeEntry('fakemod_nonexistent:b:0')],
      byCommandString: () => undefined,
      trieSearch: () => [],
      fuzzy: () => [],
      ambiguity: { pick },
    })
    expect(pick).toHaveBeenCalled()
  })

  it('iconify reports resolved items with missing icons in problems instead of dropping them silently', async () => {
    const customIcons = new McIcons({ modpack: 'e2ee' })
    const resolveStub = vi.spyOn((customIcons as any).engine, 'resolve').mockResolvedValue([makeEntry('Ghost', 'fakemod_nonexistent:ghost:0')])
    try {
      const out = await customIcons.iconify('[Ghost]', { repo: 'i/' })
      expect(out.text).toBe('[Ghost]')
      expect(out.replaced).toBe(0)
      expect(out.problems.length).toBe(1)
    }
    finally {
      resolveStub.mockRestore()
    }
  })

  // 9. Unclear.linesOfMatch, computeLayout, Picker wrapping/tabs/SGR/footer, CompactRow
  it('unclear prompt bounds long source lines and avoids an extra blank line after "in line:"', async () => {
    capturedPrompts.length = 0
    const unclear = new Unclear({
      treshold: 2,
      max: 64,
      repo: 'i/',
      modpack: 'e2ee',
      silent: false,
      short: true,
      discord: false,
    })
    const longLine = `${'<li>html '.repeat(120)}[1.3.0]${'</li>'.repeat(20)}`
    const doc = `first line\n${longLine}\nlast line`
    const match = [...doc.matchAll(capture_rgx)][0] as any
    const candidates = [makeEntry('Air', 'minecraft:air:3'), makeEntry('Ale', 'fluid:ale')]

    await unclear.pick('1.3.0', candidates, match)
    const prompt = stripAnsi(capturedPrompts.at(-1) ?? '')

    expect(prompt).not.toContain('in line:\n\n')
    expect(prompt.length).toBeLessThan(400)
  })

  it('computeLayout keeps grid within viewport height when promptLines is large', () => {
    const tallPrompt = computeLayout({ termW: 80, termH: 20, optionCount: 12, longestName: 20, promptLines: 16 })
    expect(tallPrompt.visibleRows * tallPrompt.cellH + 16 + 1).toBeLessThanOrEqual(20)
  })

  it('computeLayout clamps cellW to terminal width for narrow terminals', () => {
    const narrow = computeLayout({ termW: 40, termH: 20, optionCount: 12, longestName: 20, promptLines: 2 })
    expect(narrow.cellW).toBeLessThanOrEqual(40)
  })

  it('picker keeps single-frame height within terminal rows when prompt lines wrap or contain tabs and truncates narrow footers', async () => {
    const stdin = makeFakeTtyStdin()
    const stdout = makeFakeStdout(35, 24)
    let firstFrame = ''
    stdout.on('data', (chunk: Buffer) => {
      firstFrame += chunk.toString('utf8')
    })

    const longTabbedPrompt = `Have no clue what you looking for [1.3.1] in line:\n\t\t\t${'🧱'.repeat(20)}${'<li>html text '.repeat(60)}\nSelect Any variant:`
    const options = Array.from({ length: 12 }, (_, i) => ({
      name: `Item ${i}`,
      modname: 'Minecraft',
      caption: `minecraft:item:${i}`,
    }))

    const instance = render(
      React.createElement(Picker, {
        prompt: longTabbedPrompt,
        options,
        onResolve: () => {},
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    )

    await new Promise(r => setTimeout(r, 60))
    const snapshot = stripAnsi(firstFrame)
    instance.unmount()

    expect(snapshot).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
    const visualLines = snapshot.trimEnd().split('\n').reduce(
      (acc, line) => {
        const w = [...line].reduce((n, ch) => n + ((ch.codePointAt(0) ?? 0) > 0xFFFF ? 2 : 1), 0)
        return acc + Math.max(1, Math.ceil(w / 35))
      },
      0,
    )
    expect(visualLines).toBeLessThanOrEqual(24)
  })

  it('picker truncates even-width astral emoji prompt lines without splitting surrogates and invokes onAbort on Ctrl+C', async () => {
    const stdin = makeFakeTtyStdin()
    const stdout = makeFakeStdout(10, 12)
    let firstFrame = ''
    stdout.on('data', (chunk: Buffer) => {
      firstFrame += chunk.toString('utf8')
    })

    let aborted = false
    let resolvedCalled = false
    const prompt = Array.from({ length: 10 }, () => '🧱'.repeat(5)).join('\n')
    const instance = render(
      React.createElement(Picker, {
        prompt,
        options: [{ name: 'Stone', modname: 'Minecraft', caption: 'minecraft:stone:0' }],
        onResolve: () => {
          resolvedCalled = true
        },
        onAbort: () => {
          aborted = true
          instance.unmount()
        },
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    )

    await new Promise(r => setTimeout(r, 40))
    const snapshot = stripAnsi(firstFrame)
    expect(snapshot).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)

    stdin.write('\x03')
    await new Promise(r => setTimeout(r, 40))
    instance.unmount()

    expect(aborted).toBe(true)
    expect(resolvedCalled).toBe(false)
  })

  it('compactRow truncates long text to terminal width so compact mode does not wrap', async () => {
    const stdin = makeFakeTtyStdin()
    const stdout = makeFakeStdout(40, 8)
    let output = ''
    stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
    })

    const instance = render(
      React.createElement(CompactRow, {
        option: {
          name: 'Very Long Item Name That Overflows',
          caption: 'very_long_mod:very_long_entry:0',
          footnote: '{VeryLongNbtTag:"value"}',
        },
        selected: true,
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    )
    await new Promise(r => setTimeout(r, 30))
    const plain = stripAnsi(output).trimEnd()
    instance.unmount()

    expect(plain.split('\n')).toHaveLength(1)
  })

  // 10. Picker Grid footer overlap, empty options on Enter, non-TTY Unclear.pick, sequential mounts
  it('picker Grid does not overlap the bottom border of the last row with the footer', async () => {
    const stdin = makeFakeTtyStdin()
    const stdout = makeFakeStdout(100, 24)
    let output = ''
    stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
    })

    const instance = render(
      React.createElement(Picker, {
        prompt: 'Pick one:',
        options: [{ name: 'Stone', modname: 'Minecraft', caption: 'minecraft:stone:0' }],
        onResolve: () => {},
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    )
    await new Promise(r => setTimeout(r, 30))
    const plain = stripAnsi(output)
    instance.unmount()

    expect(plain).toContain('╰')
    expect(plain).toContain('↑↓←→ navigate')
  })

  it('picker does not resolve index 0 when Enter is pressed on empty options', async () => {
    const stdin = makeFakeTtyStdin()
    const stdout = makeFakeStdout(100, 24)
    stdout.resume()

    let resolved: number | undefined = -1 as any
    const instance = render(
      React.createElement(Picker, {
        prompt: 'Empty:',
        options: [],
        onResolve: (v) => {
          resolved = v
          instance.unmount()
        },
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    )
    await new Promise(r => setTimeout(r, 30))
    stdin.write('\r')
    await new Promise(r => setTimeout(r, 50))
    instance.unmount()

    expect(resolved).not.toBe(0)
  })

  it('unclear.pick handles non-TTY stdin cleanly without throwing raw-mode error', () => {
    const script = `
      import { Unclear } from './src/unclear.js';
      import { capture_rgx } from './src/iconizeMatch.js';
      const unclear = new Unclear({ treshold: 2, max: 64, repo: 'i/', modpack: 'e2ee', silent: false, short: true, discord: false });
      const match = [...' [Scanner]'.matchAll(capture_rgx)][0];
      const res = await unclear.pick('Scanner', [
        { name: 'Scanner', name_low: 'scanner', id: 'a:b:0', modname: 'A', modAbbr: 'a', source: 'a', entry: 'b', meta: '0', sNbt: '' },
        { name: 'Scanner', name_low: 'scanner', id: 'c:d:0', modname: 'C', modAbbr: 'c', source: 'c', entry: 'd', meta: '0', sNbt: '' },
      ], match);
      console.log('PICK_RESULT=' + String(res));
    `
    const out = spawnSync(
      process.execPath,
      ['./node_modules/tsx/dist/cli.mjs', '--input-type=module', '-e', script],
      { input: '', encoding: 'utf8' },
    )
    expect(out.status, out.stderr).toBe(0)
    expect(out.stdout).toContain('PICK_RESULT=undefined')
  })

  it('picker handles sequential mounts (Enter then Esc) cleanly on a TTY stream', async () => {
    const stdin = makeFakeTtyStdin()
    const stdout = makeFakeStdout(100, 24)
    stdout.resume()

    const mountOnce = (key: string) => Promise.race([
      new Promise<number | undefined>((resolvePick) => {
        let settled = false
        let instance: ReturnType<typeof render> | undefined
        const done = (v: number | undefined) => {
          if (settled)
            return
          settled = true
          instance?.unmount()
          instance?.waitUntilExit().then(() => resolvePick(v))
        }
        instance = render(
          React.createElement(Picker, {
            prompt: 'Sequential test:',
            options: [
              { name: 'Stone', modname: 'Minecraft', caption: 'minecraft:stone:0' },
              { name: 'Dirt', modname: 'Minecraft', caption: 'minecraft:dirt:0' },
            ],
            onResolve: done,
          }),
          {
            stdin: stdin as unknown as NodeJS.ReadStream,
            stdout: stdout as unknown as NodeJS.WriteStream,
            exitOnCtrlC: false,
            patchConsole: false,
          },
        )
        setTimeout(stdin.write.bind(stdin), 30, key)
      }),
      new Promise<'TIMEOUT'>(r => setTimeout(r, 500, 'TIMEOUT')),
    ])

    expect(await mountOnce('\r')).toBe(0)
    expect(await mountOnce('\x1B')).toBeUndefined()
  })

  // 11. useGridNavigation scroll clamping on resize AND subsequent down navigation
  it('useGridNavigation clamps scroll on resize and stays at 0 when pressing down from row 0', async () => {
    const stdin = makeFakeTtyStdin()
    const stdout = makeFakeStdout(100, 24)
    stdout.resume()

    let latestNav!: ReturnType<typeof useGridNavigation>
    function Probe(props: { total: number, columns: number, visibleRows: number }) {
      const nav = useGridNavigation(props)
      latestNav = nav
      return React.createElement(Text, null, `${nav.cursor}:${nav.scroll}`)
    }

    const instance = render(
      React.createElement(Probe, { total: 21, columns: 1, visibleRows: 2 }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    )
    await new Promise(r => setTimeout(r, 20))
    for (let i = 0; i < 6; i++)
      latestNav.onKey('down')
    await new Promise(r => setTimeout(r, 20))
    expect(latestNav.scroll).toBe(5)

    // Widen so cursor 6 sits on row 0 (maxScroll = 1), then move down to row 1 (still visible in [0, 1])
    instance.rerender(React.createElement(Probe, { total: 21, columns: 7, visibleRows: 2 }))
    await new Promise(r => setTimeout(r, 20))
    expect(latestNav.scroll).toBe(0)

    latestNav.onKey('down')
    await new Promise(r => setTimeout(r, 20))
    expect(latestNav.scroll).toBe(0)

    // With visibleRows: 0 (compact mode when availableH === 0) and cursor at row 0, scroll stays 0
    instance.rerender(React.createElement(Probe, { total: 4, columns: 4, visibleRows: 0 }))
    await new Promise(r => setTimeout(r, 20))
    instance.unmount()

    expect(latestNav.scroll).toBe(0)
  })

  // 12. AssetEx modpack filter & [Furnace] resolution
  it('keeps synthetic aspect and particle sources under modpack=e2ee', () => {
    const all = new AssetEx()
    const filtered = new AssetEx({ modpack: 'e2ee' })
    const anyAspect = all.nameDictionary.find(e => e.source === 'aspect')
    const anyParticle = all.nameDictionary.find(e => e.source === 'particle')
    expect(anyAspect).toBeDefined()
    expect(anyParticle).toBeDefined()
    expect(filtered.getById(anyAspect!.id)).toBeDefined()
    expect(filtered.getById(anyParticle!.id)).toBeDefined()
  })

  it('resolves vanilla [Furnace] to minecraft:furnace:0 with minecraft/furnace__0 icon', async () => {
    const res = await icons.resolve('[Furnace]')
    expect(res.status).toBe('resolved')
    if (res.status === 'resolved') {
      expect(res.items[0].id).toBe('minecraft:furnace:0')
      expect(res.items[0].icon).toBe('minecraft/furnace__0')
    }
  })

  // 13. abbr(), computeStoreDigest, and isgd
  it('abbreviates lowercase mod names instead of returning empty string', () => {
    expect(abbr('enderio')).not.toBe('')
  })

  it('computeStoreDigest does not mutate data.modpacks arrays in place', () => {
    const sources = ['zeta', 'alpha']
    computeStoreDigest({ modpacks: { test: sources } })
    expect(sources).toEqual(['zeta', 'alpha'])
  })

  it('isgd rejects on ClientRequest error events without unhandled error crashes', async () => {
    const spy = vi.spyOn(https, 'get').mockImplementation(() => {
      const req = new EventEmitter() as any
      queueMicrotask(() => {
        req.emit('error', new Error('ENOTFOUND'))
      })
      return req
    })
    try {
      await expect(isgd('https://example.com/neterr')).rejects.toThrow('ENOTFOUND')
    }
    finally {
      spy.mockRestore()
    }
  })

  it('isgd rejects on HTTP error status codes', async () => {
    const spy = vi.spyOn(https, 'get').mockImplementation((_url: any, cb: any) => {
      const req = new EventEmitter() as any
      queueMicrotask(() => {
        const res = new EventEmitter() as any
        res.statusCode = 400
        cb(res)
        res.emit('data', 'Error: invalid URL')
        res.emit('end')
      })
      return req
    })
    try {
      await expect(isgd('https://example.com/bad')).rejects.toThrow()
    }
    finally {
      spy.mockRestore()
    }
  })

  // 14. Behavioral tests for CLI arg parsing and src/tool/* modules
  it('parseCliArgs preserves --max=0 and clamps negative limits to 0', () => {
    const zero = parseCliArgs({ max: '0', treshold: '0', repo: 'i/', short: false, discord: false })
    expect(zero.max).toBe(0)
    const neg = parseCliArgs({ max: '-5', treshold: '-2', repo: 'i/', short: false, discord: false })
    expect(neg.max).toBe(0)
    expect(neg.treshold).toBe(0)
  })

  it('compiled tool/names.js and tool/preparse.js import cleanly under native Node ESM', () => {
    const cacheDir = resolve(PROJECT_ROOT, 'node_modules/.cache')
    mkdirSync(cacheDir, { recursive: true })
    const tmpOut = mkdtempSync(join(cacheDir, 'mc-icons-esm-'))
    try {
      const compiled = spawnSync(
        process.execPath,
        [resolve(PROJECT_ROOT, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json', '--outDir', tmpOut, '--incremental', 'false'],
        { cwd: PROJECT_ROOT, encoding: 'utf8' },
      )
      expect(compiled.status, compiled.stdout + compiled.stderr).toBe(0)

      for (const rel of ['tool/names.js', 'tool/preparse.js']) {
        const target = resolve(tmpOut, rel)
        expect(existsSync(target), `${rel} should be emitted`).toBe(true)
        const out = spawnSync(
          process.execPath,
          ['--input-type=module', '-e', `import(${JSON.stringify(`file://${target.replace(/\\/g, '/')}`)})`],
          { encoding: 'utf8' },
        )
        expect(out.status, out.stderr).toBe(0)
      }
    }
    finally {
      rmSync(tmpOut, { recursive: true, force: true })
    }
  }, 30_000)

  it('parseModlistJson strips UTF-8 BOM without throwing', () => {
    const parsed = parseModlistJson('\uFEFF{"m":{"modId":"m","name":"Mod"}}')
    expect(parsed.m.name).toBe('Mod')
  })

  it('appendNames keeps distinct iconless entries instead of collapsing them onto undefined', () => {
    const fakeNames: Record<string, string[]> = {}
    const spies = [
      vi.spyOn(asset, 'items', 'get').mockReturnValue({}),
      vi.spyOn(asset, 'images', 'get').mockReturnValue({}),
      vi.spyOn(asset, 'nbt', 'get').mockReturnValue({}),
      vi.spyOn(asset, 'mods', 'get').mockReturnValue({}),
      vi.spyOn(asset, 'names', 'get').mockReturnValue(fakeNames),
    ]
    try {
      appendNames({
        'fakemod:first:0': { name: 'GhostItem' },
        'fakemod:second:0': { name: 'GhostItem' },
      } as any)

      expect(fakeNames.GhostItem).toEqual(['fakemod:first:0', 'fakemod:second:0'])
    }
    finally {
      for (const s of spies)
        s.mockRestore()
    }
  })

  it('appendImage resolves PROJECT_ROOT paths cleanly from any CWD and grabImages awaits tree.add', async () => {
    const sample = resolve(PROJECT_ROOT, 'i/placeholder/pickaxe__0.png')
    const tmp = mkdtempSync(join(tmpdir(), 'mc-icons-img-'))
    const srcPng = join(tmp, 'unique.png')
    await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 17, g: 34, b: 51, alpha: 255 } },
    }).png().toFile(srcPng)

    const prevCwd = process.cwd()
    const spies = [
      vi.spyOn(asset, 'items', 'get').mockReturnValue({}),
      vi.spyOn(asset, 'images', 'get').mockReturnValue({}),
    ]
    try {
      process.chdir(tmp)
      const direct = await appendImage(sample)
      expect(asset.images[direct.imgHash]).not.toContain(PROJECT_ROOT.replace(/\\/g, '/'))

      let treeReadyInCallback = false
      await grabImages(
        [{
          filePath: srcPng,
          fileName: '__test_tmp____sample__0.png',
          source: '__test_tmp__',
          entry: 'sample',
          meta: 0,
        }],
        x => x,
        () => {
          treeReadyInCallback = !!tree.get('__test_tmp__', 'sample', 0)
        },
        { rootDir: tmp },
      )
      expect(treeReadyInCallback).toBe(true)
      expect(existsSync(join(tmp, 'i/__test_tmp__/sample__0.png'))).toBe(true)
    }
    finally {
      for (const s of spies)
        s.mockRestore()
      flushHashCache()
      try {
        getHashCacheDb().prepare('DELETE FROM hash_cache WHERE source_path = ?').run(srcPng)
      }
      catch {}
      process.chdir(prevCwd)
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('addName formats numeric meta 0 consistently as placeholder:pickaxe:0', () => {
    const prev = asset.names['Placeholder pickaxe:0']
    try {
      delete asset.names['Placeholder pickaxe:0']
      addName('pickaxe', 0)
      expect(asset.names['Placeholder pickaxe:0']).toEqual(['placeholder:pickaxe:0'])
    }
    finally {
      if (prev === undefined)
        delete asset.names['Placeholder pickaxe:0']
      else
        asset.names['Placeholder pickaxe:0'] = prev
    }
  })

  it('prune resolves paths against rootDir even when invoked from another CWD', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mc-icons-prune-'))
    const otherCwd = mkdtempSync(join(tmpdir(), 'mc-icons-cwd-'))
    const modDir = join(root, 'i', 'testmod')
    mkdirSync(modDir, { recursive: true })
    for (let i = 0; i < 1000; i++)
      writeFileSync(join(modDir, `item__0__h${i}.png`), '')

    const prevCwd = process.cwd()
    try {
      process.chdir(otherCwd)
      await prune(root)
      expect(existsSync(join(modDir, 'item__0__h0.png'))).toBe(false)
    }
    finally {
      process.chdir(prevCwd)
      rmSync(root, { recursive: true, force: true })
      rmSync(otherCwd, { recursive: true, force: true })
    }
  })

  it('grabImages prioritizes minecraft over alphabetically earlier mods sharing identical pixels', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mc-icons-prio-'))
    const sharedPng = join(tmp, 'shared.png')
    await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 99, g: 88, b: 77, alpha: 255 } },
    }).png().toFile(sharedPng)

    const fakeItems = {}
    const fakeImages: Record<string, string> = {}
    const spies = [
      vi.spyOn(asset, 'items', 'get').mockReturnValue(fakeItems),
      vi.spyOn(asset, 'images', 'get').mockReturnValue(fakeImages),
    ]
    try {
      await grabImages(
        [
          { filePath: sharedPng, fileName: 'libvulpes__coalgenerator__0.png', source: 'libvulpes', entry: 'coalgenerator', meta: 0 },
          { filePath: sharedPng, fileName: 'minecraft__furnace__0.png', source: 'minecraft', entry: 'furnace', meta: 0 },
        ],
        x => x,
        () => {},
        { rootDir: tmp },
      )

      const hash = tree.get('minecraft', 'furnace', 0)!
      expect(hash).toBeDefined()
      expect(tree.get('libvulpes', 'coalgenerator', 0)).toBe(hash)
      expect(fakeImages[hash]).toBe('minecraft/furnace__0')
      expect(existsSync(join(tmp, 'i/minecraft/furnace__0.png'))).toBe(true)
      expect(existsSync(join(tmp, 'i/libvulpes/coalgenerator__0.png'))).toBe(false)
    }
    finally {
      for (const s of spies)
        s.mockRestore()
      flushHashCache()
      try {
        getHashCacheDb().prepare('DELETE FROM hash_cache WHERE source_path = ?').run(sharedPng)
      }
      catch {}
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('appendImage upgrades non-minecraft hash, preserves placeholder/*, handles initOld upgrades, and rolls back on copy error', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mc-icons-upgrade-'))
    const srcPng = join(tmp, 'furnace.png')
    await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 42, g: 43, b: 44, alpha: 255 } },
    }).png().toFile(srcPng)
    const hash = await getHash(srcPng)

    mkdirSync(join(tmp, 'i/minecraft'), { recursive: true })
    mkdirSync(join(tmp, 'i/libvulpes'), { recursive: true })
    writeFileSync(join(tmp, 'i/libvulpes/coalgenerator__0.png'), 'dummy')
    const fakeItems: Record<string, any> = {}
    const fakeImages: Record<string, string> = { [hash]: 'libvulpes/coalgenerator__0' }
    const spies = [
      vi.spyOn(asset, 'items', 'get').mockReturnValue(fakeItems),
      vi.spyOn(asset, 'images', 'get').mockReturnValue(fakeImages),
    ]
    try {
      // 1. Upgrade non-minecraft entry to minecraft
      const up = await appendImage(srcPng, 'i/minecraft/furnace__0.png', { source: 'minecraft', entry: 'furnace', meta: 0 }, tmp)
      expect(up.isAdded).toBe(true)
      expect(fakeImages[hash]).toBe('minecraft/furnace__0')
      expect(existsSync(join(tmp, 'i/minecraft/furnace__0.png'))).toBe(true)

      // 2. Never overwrite placeholder/* with minecraft/*
      fakeImages[hash] = 'placeholder/null'
      const ph = await appendImage(srcPng, 'i/minecraft/air__0.png', { source: 'minecraft', entry: 'air', meta: 0 }, tmp)
      expect(ph.isAdded).toBeUndefined()
      expect(fakeImages[hash]).toBe('placeholder/null')

      // 3. initOld (--no-overwrite) retains existing file, upgrades non-minecraft, preserves equal-priority, and guards EEXIST mismatch
      fakeImages[hash] = 'libvulpes/coalgenerator__0'
      fakeItems.minecraft = { furnace: { 0: { '': hash } } }
      await initOld(() => {}, tmp)
      expect(fakeImages[hash]).toBe('libvulpes/coalgenerator__0')

      const eqMod = await appendImage(srcPng, 'i/other/mod__0.png', { source: 'other', entry: 'mod', meta: 0 }, tmp)
      expect(eqMod.isAdded).toBeUndefined()
      expect(fakeImages[hash]).toBe('libvulpes/coalgenerator__0')

      // Pre-existing file at destination with DIFFERENT pixels must roll back on EEXIST
      const otherPng = join(tmp, 'other.png')
      await sharp({
        create: { width: 16, height: 16, channels: 4, background: { r: 200, g: 100, b: 50, alpha: 255 } },
      }).png().toFile(otherPng)
      writeFileSync(join(tmp, 'i/minecraft/mismatch__0.png'), readFileSync(otherPng))
      const mismatch = await appendImage(srcPng, 'i/minecraft/mismatch__0.png', { source: 'minecraft', entry: 'mismatch', meta: 0 }, tmp)
      expect(mismatch.isAdded).toBeUndefined()
      expect(fakeImages[hash]).toBe('libvulpes/coalgenerator__0')

      const upOld = await appendImage(srcPng, 'i/minecraft/furnace_old__0.png', { source: 'minecraft', entry: 'furnace', meta: 0 }, tmp)
      expect(upOld.isAdded).toBe(true)
      expect(fakeImages[hash]).toBe('minecraft/furnace_old__0')

      // 4. Roll back on non-EEXIST copy error (missing parent directory -> ENOENT)
      resetOldPathHash()
      fakeImages[hash] = 'libvulpes/coalgenerator__0'
      const fail = await appendImage(srcPng, 'i/missing_dir/furnace__0.png', { source: 'minecraft', entry: 'furnace', meta: 0 }, tmp)
      expect(fail.isAdded).toBeUndefined()
      expect(fakeImages[hash]).toBe('libvulpes/coalgenerator__0')
    }
    finally {
      resetOldPathHash()
      for (const s of spies)
        s.mockRestore()
      flushHashCache()
      try {
        getHashCacheDb().prepare('DELETE FROM hash_cache WHERE source_path = ?').run(srcPng)
      }
      catch {}
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('appendNames prefers minecraft:* over alphabetically earlier mods sharing an icon path', () => {
    const fakeNames: Record<string, string[]> = {}
    const fakeItems = {
      libvulpes: { coalgenerator: { 0: { '': 'h1' } } },
      minecraft: { furnace: { 0: { '': 'h1' } } },
    }
    const fakeImages = { h1: 'minecraft/furnace__0' }
    const spies = [
      vi.spyOn(asset, 'items', 'get').mockReturnValue(fakeItems),
      vi.spyOn(asset, 'images', 'get').mockReturnValue(fakeImages),
      vi.spyOn(asset, 'nbt', 'get').mockReturnValue({}),
      vi.spyOn(asset, 'mods', 'get').mockReturnValue({}),
      vi.spyOn(asset, 'names', 'get').mockReturnValue(fakeNames),
    ]
    try {
      appendNames({
        'libvulpes:coalgenerator:0': { name: 'Furnace' },
        'minecraft:furnace:0': { name: 'Furnace' },
      } as any)

      expect(fakeNames.Furnace).toEqual(['minecraft:furnace:0'])
    }
    finally {
      for (const s of spies)
        s.mockRestore()
    }
  })

  it('appendNames skips meta 32767 wildcards so they do not shadow concrete meta 0 entries', () => {
    const fakeNames: Record<string, string[]> = {}
    const fakeItems = {
      forestry: { wax_cast: { 0: { '': 'h1' } } },
      minecraft: { chainmail_helmet: { 0: { '': 'h2' } } },
    }
    const fakeImages = { h1: 'forestry/wax_cast__0', h2: 'minecraft/chainmail_helmet__0' }
    const spies = [
      vi.spyOn(asset, 'items', 'get').mockReturnValue(fakeItems),
      vi.spyOn(asset, 'images', 'get').mockReturnValue(fakeImages),
      vi.spyOn(asset, 'nbt', 'get').mockReturnValue({}),
      vi.spyOn(asset, 'mods', 'get').mockReturnValue({}),
      vi.spyOn(asset, 'names', 'get').mockReturnValue(fakeNames),
    ]
    try {
      appendNames({
        'forestry:wax_cast:32767': { name: 'Wax Cast' },
        'forestry:wax_cast:0': { name: 'Wax Cast' },
        'minecraft:chainmail_helmet:32767': { name: 'Chain Helmet' },
        'minecraft:chainmail_helmet:0': { name: 'Chain Helmet' },
      } as any)

      expect(fakeNames['Wax Cast']).toEqual(['forestry:wax_cast:0'])
      expect(fakeNames['Chain Helmet']).toEqual(['minecraft:chainmail_helmet:0'])
    }
    finally {
      for (const s of spies)
        s.mockRestore()
    }
  })

  it('tree.add preserves existing hash by default and replaces it when overwrite=true', () => {
    const fakeItems: Record<string, any> = {}
    const spy = vi.spyOn(asset, 'items', 'get').mockReturnValue(fakeItems)
    try {
      expect(tree.add({ source: 'minecraft', entry: 'furnace', meta: 0, imgHash: 'h1' })).toBeUndefined()
      expect(tree.add({ source: 'minecraft', entry: 'furnace', meta: 0, imgHash: 'h2' })).toBe('h1')
      expect(tree.get('minecraft', 'furnace', 0)).toBe('h1')

      expect(tree.add({ source: 'minecraft', entry: 'furnace', meta: 0, imgHash: 'h2' }, true)).toBe('h1')
      expect(tree.get('minecraft', 'furnace', 0)).toBe('h2')
    }
    finally {
      spy.mockRestore()
    }
  })

  it('grabImages updates stale tree hashes across overwrite and --no-overwrite priority upgrades', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mc-icons-stale-'))
    const sharedPng = join(tmp, 'shared.png')
    await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 77, g: 88, b: 99, alpha: 255 } },
    }).png().toFile(sharedPng)

    const fakeItems: Record<string, any> = {
      libvulpes: { coalgenerator: { 0: { '': 'stale_hash' } } },
      minecraft: { furnace: { 0: { '': 'stale_hash' } } },
    }
    const fakeImages: Record<string, string> = { stale_hash: 'libvulpes/coalgenerator__0' }
    const spies = [
      vi.spyOn(asset, 'items', 'get').mockReturnValue(fakeItems),
      vi.spyOn(asset, 'images', 'get').mockReturnValue(fakeImages),
    ]
    try {
      // 1. Overwrite mode migrates both entries from stale_hash to the new hash & minecraft path
      await grabImages(
        [
          { filePath: sharedPng, fileName: 'libvulpes__coalgenerator__0.png', source: 'libvulpes', entry: 'coalgenerator', meta: 0 },
          { filePath: sharedPng, fileName: 'minecraft__furnace__0.png', source: 'minecraft', entry: 'furnace', meta: 0 },
        ],
        x => x,
        () => {},
        { rootDir: tmp },
      )
      const newHash = tree.get('minecraft', 'furnace', 0)!
      expect(newHash).not.toBe('stale_hash')
      expect(tree.get('libvulpes', 'coalgenerator', 0)).toBe(newHash)
      expect(fakeImages[newHash]).toBe('minecraft/furnace__0')

      // 2. --no-overwrite (initOld) also upgrades stale tree hash when minecraft priority beats existing
      const tmp2 = mkdtempSync(join(tmpdir(), 'mc-icons-stale-old-'))
      try {
        mkdirSync(join(tmp2, 'i/libvulpes'), { recursive: true })
        writeFileSync(join(tmp2, 'i/libvulpes/coalgenerator__0.png'), 'dummy')
        fakeItems.minecraft.furnace[0][''] = 'stale_hash'
        fakeImages.stale_hash = 'libvulpes/coalgenerator__0'
        await initOld(() => {}, tmp2)
        expect(fakeImages.stale_hash).toBe('libvulpes/coalgenerator__0')
        await grabImages(
          [{ filePath: sharedPng, fileName: 'minecraft__furnace__0.png', source: 'minecraft', entry: 'furnace', meta: 0 }],
          x => x,
          () => {},
          { rootDir: tmp2 },
        )
        expect(tree.get('minecraft', 'furnace', 0)).toBe(newHash)
        expect(fakeImages[newHash]).toBe('minecraft/furnace__0')
      }
      finally {
        resetOldPathHash()
        rmSync(tmp2, { recursive: true, force: true })
      }
    }
    finally {
      for (const s of spies)
        s.mockRestore()
      flushHashCache()
      try {
        getHashCacheDb().prepare('DELETE FROM hash_cache WHERE source_path = ?').run(sharedPng)
      }
      catch {}
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('beginRun/endRun preserve first-writer-wins across stages and copy failures leave no dangling tree hash', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mc-icons-run-'))
    const pngA = join(tmp, 'a.png')
    const pngB = join(tmp, 'b.png')
    await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 255 } } }).png().toFile(pngA)
    await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 40, g: 50, b: 60, alpha: 255 } } }).png().toFile(pngB)
    const hashA = await getHash(pngA)
    const hashB = await getHash(pngB)

    const fakeItems: Record<string, any> = {}
    const fakeImages: Record<string, string> = {}
    const spies = [
      vi.spyOn(asset, 'items', 'get').mockReturnValue(fakeItems),
      vi.spyOn(asset, 'images', 'get').mockReturnValue(fakeImages),
    ]
    try {
      beginRun()
      await grabImages(
        [{ filePath: pngA, fileName: 'minecraft__furnace__0.png', source: 'minecraft', entry: 'furnace', meta: 0 }],
        x => x,
        () => {},
        { rootDir: tmp },
      )
      await grabImages(
        [{ filePath: pngB, fileName: 'minecraft__furnace__0.png', source: 'minecraft', entry: 'furnace', meta: 0 }],
        x => x,
        () => {},
        { rootDir: tmp },
      )
      expect(tree.get('minecraft', 'furnace', 0)).toBe(hashA)
      expect(fakeImages[hashB]).toBeUndefined()
      expect(await getHash(join(tmp, 'i/minecraft/furnace__0.png'))).toBe(hashA)
      endRun()

      // Copy failure on first item sharing hash rolls back and lets the second item copy cleanly
      mkdirSync(join(tmp, 'i/minecraft/broken__0.png'), { recursive: true })
      await grabImages(
        [
          { filePath: pngB, fileName: 'minecraft__broken__0.png', source: 'minecraft', entry: 'broken', meta: 0 },
          { filePath: pngB, fileName: 'minecraft__fallback__0.png', source: 'minecraft', entry: 'fallback', meta: 0 },
        ],
        x => x,
        () => {},
        { rootDir: tmp },
      )
      expect(tree.get('minecraft', 'broken', 0)).toBeUndefined()
      expect(tree.get('minecraft', 'fallback', 0)).toBe(hashB)
      expect(fakeImages[hashB]).toBe('minecraft/fallback__0')
      expect(existsSync(join(tmp, 'i/minecraft/fallback__0.png'))).toBe(true)
    }
    finally {
      endRun()
      for (const s of spies)
        s.mockRestore()
      flushHashCache()
      try {
        const stmt = getHashCacheDb().prepare('DELETE FROM hash_cache WHERE source_path = ?')
        stmt.run(pngA)
        stmt.run(pngB)
      }
      catch {}
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('generatePlaceholders overwrites stale placeholder hashes and registers placeholder:null in temp rootDir', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mc-icons-ph-'))
    mkdirSync(join(tmp, 'i/placeholder'), { recursive: true })
    writeFileSync(join(tmp, 'i/placeholder/null.png'), readFileSync(resolve(PROJECT_ROOT, 'i/placeholder/null.png')))

    const fakeItems: Record<string, any> = {
      placeholder: {
        pickaxe: { 0: { '': 'stale_ph_hash' } },
        null: { 0: { '': 'stale_null_hash' } },
      },
    }
    const fakeNames: Record<string, string[]> = {}
    const spies = [
      vi.spyOn(asset, 'items', 'get').mockReturnValue(fakeItems),
      vi.spyOn(asset, 'names', 'get').mockReturnValue(fakeNames),
    ]
    try {
      await generatePlaceholders(tmp)
      expect(tree.get('placeholder', 'pickaxe', 0)).not.toBe('stale_ph_hash')
      expect(tree.get('placeholder', 'null')).not.toBe('stale_null_hash')
      expect(fakeNames['Placeholder null']).toEqual(['placeholder:null'])
      expect(fakeNames['Placeholder pickaxe:0']).toEqual(['placeholder:pickaxe:0'])

      // Under overwrite=false (registerPlaceholders(false)), existing hashes are preserved
      fakeItems.placeholder.pickaxe[0][''] = 'kept_ph_hash'
      fakeItems.placeholder.null[0][''] = 'kept_null_hash'
      await registerPlaceholders(false, tmp)
      expect(tree.get('placeholder', 'pickaxe', 0)).toBe('kept_ph_hash')
      expect(tree.get('placeholder', 'null')).toBe('kept_null_hash')
    }
    finally {
      flushHashCache()
      try {
        getHashCacheDb().prepare('DELETE FROM hash_cache WHERE source_path LIKE ?').run(`${join(tmp, '%')}`)
        getHashCacheDb().prepare('DELETE FROM hash_cache WHERE source_path LIKE ?').run(`${join(tmp, '%').replace(/\\/g, '/')}`)
      }
      catch {}
      for (const s of spies)
        s.mockRestore()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('data.ts parses --no-stage and --no-overwrite cleanly via citty', () => {
    const def = parseArgs([], dataMain.args as any)
    expect(def.overwrite).toBe(true)
    expect(def.stage).toBe(true)

    const negated = parseArgs(['--no-stage', '--no-overwrite'], dataMain.args as any)
    expect(negated.overwrite).toBe(false)
    expect(negated.stage).toBe(false)
  })
})
