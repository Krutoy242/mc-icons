import type { PickerOpts } from './types.js'
import process from 'node:process'
import { render } from 'ink'
import React from 'react'
import { Picker } from './Picker.js'

export type { PickerOption, PickerOpts } from './types.js'

export function pick(opts: PickerOpts): Promise<number | undefined> {
  if (!process.stdin.isTTY || !opts.options.length)
    return Promise.resolve(undefined)

  if (process.stdout.isTTY)
    process.stdout.write('\n')

  return new Promise((resolve) => {
    let resolved = false
    let aborted = false
    let value: number | undefined
    let instance: ReturnType<typeof render> | undefined

    const finish = (chosen: number | undefined) => {
      if (resolved)
        return
      resolved = true
      value = chosen
      instance?.unmount()
    }

    const abort = () => {
      if (resolved)
        return
      resolved = true
      aborted = true
      instance?.unmount()
    }

    instance = render(
      React.createElement(Picker, {
        prompt: opts.prompt,
        options: opts.options,
        onResolve: finish,
        onAbort: abort,
      }),
      { exitOnCtrlC: false },
    )

    // Resolve only after Ink has fully torn down (raw mode off, cursor
    // restored, final frame flushed). Otherwise downstream terminal output
    // interleaves with Ink's teardown escapes and renders as ANSI garbage.
    instance.waitUntilExit().then(
      () => {
        if (aborted)
          process.exit(130)
        resolve(value)
      },
      () => resolve(undefined),
    )
  })
}
