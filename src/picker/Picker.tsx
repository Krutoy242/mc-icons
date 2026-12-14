import type { PickerOption } from './types.js'
import { Box, Text, useInput, useStdout } from 'ink'
import React, { useEffect, useMemo, useState } from 'react'
import { CompactRow } from './CompactRow.js'
import { Grid } from './Grid.js'
import { computeLayout, FOOTER_LINES } from './layout.js'
import { useGridNavigation } from './useGridNavigation.js'

interface Props {
  prompt: string
  options: PickerOption[]
  onResolve: (index: number | undefined) => void
  onAbort?: () => void
}

interface Size { columns: number, rows: number }

function getSize(stdout: NodeJS.WriteStream | undefined): Size {
  return {
    columns: stdout?.columns ?? 80,
    rows: stdout?.rows ?? 24,
  }
}

// Wrap ANSI-styled prompt text to `maxWidth` columns and cap total visual lines.
function fitPrompt(prompt: string, maxWidth: number, maxLines: number): { text: string, lines: number } {
  const width = Math.max(1, maxWidth)
  const visualLines: string[] = []
  // eslint-disable-next-line no-control-regex
  const ansiRe = /\x1B\[[0-9;?]*[a-z]/gi

  for (const rawLine of prompt.replace(/\t/g, '    ').split('\n')) {
    let cur = ''
    let curWidth = 0
    let lastIndex = 0
    let activeSgr = ''

    const charWidth = (ch: string) => ((ch.codePointAt(0) ?? 0) > 0xFFFF ? 2 : 1)
    const pushChar = (ch: string) => {
      const cw = charWidth(ch)
      if (curWidth > 0 && curWidth + cw > width) {
        visualLines.push(activeSgr ? `${cur}\x1B[0m` : cur)
        cur = activeSgr
        curWidth = 0
      }
      cur += ch
      curWidth += cw
    }

    for (const m of rawLine.matchAll(ansiRe)) {
      const idx = m.index ?? 0
      for (const ch of rawLine.slice(lastIndex, idx))
        pushChar(ch)
      const seq = m[0]
      cur += seq
      if (seq.endsWith('m')) {
        if (seq === '\x1B[0m' || seq === '\x1B[m')
          activeSgr = ''
        else
          activeSgr += seq
      }
      lastIndex = idx + seq.length
    }
    for (const ch of rawLine.slice(lastIndex))
      pushChar(ch)

    visualLines.push(activeSgr ? `${cur}\x1B[0m` : cur)
  }

  if (visualLines.length <= maxLines)
    return { text: visualLines.join('\n'), lines: visualLines.length }

  const kept = visualLines.slice(0, maxLines)
  const last = kept[kept.length - 1]
  // eslint-disable-next-line no-control-regex
  const plainLast = last.replace(/\x1B\[[0-9;?]*[a-z]/gi, '')
  const charWidth = (ch: string) => ((ch.codePointAt(0) ?? 0) > 0xFFFF ? 2 : 1)
  let plainWidth = 0
  for (const ch of plainLast)
    plainWidth += charWidth(ch)
  if (plainWidth >= width) {
    let out = ''
    let w = 0
    for (const ch of plainLast) {
      const cw = charWidth(ch)
      if (w + cw > Math.max(0, width - 1))
        break
      out += ch
      w += cw
    }
    kept[kept.length - 1] = `${out}…`
  }
  else {
    kept[kept.length - 1] = `${last}…`
  }
  return { text: kept.join('\n'), lines: kept.length }
}

export function Picker({ prompt, options, onResolve, onAbort }: Props) {
  const { stdout } = useStdout()
  const [size, setSize] = useState<Size>(() => getSize(stdout))

  useEffect(() => {
    if (!stdout)
      return
    const handler = () => setSize(getSize(stdout))
    stdout.on('resize', handler)
    return () => {
      stdout.off('resize', handler)
    }
  }, [stdout])

  const longestName = useMemo(
    () => options.reduce((m, o) => Math.max(m, o.name.length), 0),
    [options],
  )

  const maxPromptLines = Math.max(
    1,
    Math.min(8, size.rows - FOOTER_LINES - Math.min(Math.max(options.length, 1), 3)),
  )

  const fittedPrompt = useMemo(
    () => fitPrompt(prompt, size.columns, maxPromptLines),
    [prompt, size.columns, maxPromptLines],
  )

  const layout = useMemo(
    () => computeLayout({
      termW: size.columns,
      termH: size.rows,
      optionCount: options.length,
      longestName,
      promptLines: fittedPrompt.lines,
    }),
    [size.columns, size.rows, options.length, longestName, fittedPrompt.lines],
  )

  const { cursor, scroll, onKey } = useGridNavigation({
    total: options.length,
    columns: layout.columns,
    visibleRows: layout.visibleRows,
  })

  useInput((input, key) => {
    if (key.return) {
      onResolve(options.length > 0 ? cursor : undefined)
      return
    }
    if (key.ctrl && input === 'c') {
      if (onAbort)
        onAbort()
      else
        onResolve(undefined)
      return
    }
    if (key.escape || input === 'q') {
      onResolve(undefined)
      return
    }
    if (key.upArrow)
      onKey('up')
    else if (key.downArrow)
      onKey('down')
    else if (key.leftArrow)
      onKey('left')
    else if (key.rightArrow)
      onKey('right')
  })

  if (layout.mode === 'compact') {
    const start = scroll
    const end = Math.min(options.length, scroll + layout.visibleRows)
    const rows: React.ReactNode[] = []
    for (let i = start; i < end; i++) {
      rows.push(
        <CompactRow key={i} option={options[i]} selected={i === cursor} width={size.columns} />,
      )
    }
    return (
      <Box flexDirection="column">
        <Text>{fittedPrompt.text}</Text>
        {rows}
        <Box width={size.columns}>
          <Text dimColor wrap="truncate-end">↑↓ navigate · Enter select · Esc cancel</Text>
        </Box>
      </Box>
    )
  }

  return (
    <Box flexDirection="column">
      <Text>{fittedPrompt.text}</Text>
      <Grid
        options={options}
        cursor={cursor}
        scroll={scroll}
        layout={layout}
      />
      <Box width={size.columns}>
        <Text dimColor wrap="truncate-end">↑↓←→ navigate · Enter select · Esc cancel</Text>
      </Box>
    </Box>
  )
}
