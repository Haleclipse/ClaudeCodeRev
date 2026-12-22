import * as React from 'react'
import { useLayoutEffect } from 'react'
import { PassThrough } from 'stream'
import { stripAnsi } from '../ink/stripAnsi.js'
import { TerminalWriteProvider } from '../ink/useTerminalNotification.js'
import { render, useApp } from '../ink.js'

// This is a workaround for the fact that Ink doesn't support multiple <Static>
// components in the same render tree. Instead of using a <Static> we just render
// the component to a string and then print it to stdout

// There is no terminal behind a static render, so escape sequences that
// components write (progress reporting and the like) are dropped.
function discardTerminalWrite(): void {}

/**
 * Wrapper component that exits after rendering.
 * Uses useLayoutEffect to ensure we wait for React's commit phase to complete
 * before exiting. This is more robust than process.nextTick() for React 19's
 * async render cycle.
 */
export function RenderOnceAndExit({
  children,
}: {
  children: React.ReactNode
}): React.ReactNode {
  const { exit } = useApp()

  // useLayoutEffect runs synchronously after React commits DOM mutations.
  // setTimeout(0) defers exit to allow Ink to flush output to the stream.
  useLayoutEffect(() => {
    const timer = setTimeout(exit, 0)
    return () => clearTimeout(timer)
  }, [exit])

  return <>{children}</>
}

/**
 * Renders a React node to a string with ANSI escape codes (for terminal output).
 */
export async function renderToAnsiString(
  node: React.ReactNode,
  columns?: number,
): Promise<string> {
  let output = ''
  let captured = false

  // Capture the first write. Set .columns so Ink (ink.tsx:~165) picks up a
  // chosen width instead of PassThrough's undefined → 80 fallback —
  // useful for rendering at terminal width for file dumps that should
  // match what the user sees on screen.
  const stream = new PassThrough()
  if (columns !== undefined) {
    ;(stream as unknown as { columns: number }).columns = columns
  }
  stream.on('data', chunk => {
    // Keep only the first frame's write to avoid duplication (Ink outputs
    // multiple frames in non-TTY mode); later writes are ignored.
    if (captured) return
    captured = true
    output = chunk.toString()
  })

  // Render the component wrapped in RenderOnceAndExit
  // Non-TTY stdout (PassThrough) gives full-frame output instead of diffs
  const instance = await render(
    <RenderOnceAndExit>
      <TerminalWriteProvider value={discardTerminalWrite}>
        {node}
      </TerminalWriteProvider>
    </RenderOnceAndExit>,
    {
      stdout: stream as unknown as NodeJS.WriteStream,
      patchConsole: false,
    },
  )

  // Wait for the component to exit naturally
  await instance.waitUntilExit()

  return output
}

/**
 * Renders a React node to a plain text string (ANSI codes stripped).
 */
export async function renderToString(
  node: React.ReactNode,
  columns?: number,
): Promise<string> {
  const output = await renderToAnsiString(node, columns)
  return stripAnsi(output)
}
