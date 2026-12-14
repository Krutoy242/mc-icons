import type { PickerOption } from './types.js'
import chalk from 'chalk'
import { Box, Text, useStdout } from 'ink'
import React from 'react'

interface Props {
  option: PickerOption
  selected: boolean
  width?: number
}

export function CompactRow({ option, selected, width }: Props) {
  const { stdout } = useStdout()
  const rowWidth = Math.max(1, width ?? stdout?.columns ?? 80)
  const name = chalk.green(option.name)
  const caption = option.caption ? chalk.rgb(0, 158, 145)(option.caption) : ''
  const foot = option.footnote ? ` ${chalk.rgb(33, 173, 204)(option.footnote)}` : ''
  const text = `[${name}] <${caption}>${foot}`
  return (
    <Box width={rowWidth}>
      <Text inverse={selected} wrap="truncate-end">{`${selected ? '›' : ' '}${text}`}</Text>
    </Box>
  )
}
