import type { Layout } from './layout.js'
import type { PickerOption } from './types.js'
import { Box } from 'ink'
import React from 'react'
import { Cell } from './Cell.js'

interface Props {
  options: PickerOption[]
  cursor: number
  scroll: number
  layout: Layout
}

export function Grid({ options, cursor, scroll, layout }: Props) {
  const { columns, visibleRows, cellW, cellH, cardW } = layout
  const rowNodes: { key: number, cells: React.ReactNode[] }[] = []
  const startRow = scroll
  const endRow = scroll + visibleRows

  for (let r = startRow; r < endRow; r++) {
    const cells: React.ReactNode[] = []
    for (let c = 0; c < columns; c++) {
      const idx = r * columns + c
      if (idx >= options.length)
        break
      cells.push(
        <Cell
          key={idx}
          option={options[idx]}
          selected={idx === cursor}
          cardW={cardW}
          cellW={cellW}
          cellH={cellH}
        />,
      )
    }
    if (cells.length === 0)
      break
    rowNodes.push({ key: r, cells })
  }

  return (
    <Box flexDirection="column">
      {rowNodes.map((row, idx) => (
        <Box key={row.key} flexDirection="row" marginBottom={idx < rowNodes.length - 1 ? -1 : 0}>
          {row.cells}
        </Box>
      ))}
    </Box>
  )
}
