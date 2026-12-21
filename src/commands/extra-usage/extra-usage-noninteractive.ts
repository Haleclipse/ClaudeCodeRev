import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { runExtraUsage } from './extra-usage-core.js'

export async function call(): Promise<{ type: 'text'; value: string }> {
  // Open a browser on this machine only for -p runs. In an interactive session
  // this variant serves Remote Control clients, which just get the URL.
  const result = await runExtraUsage({
    openInBrowser: getIsNonInteractiveSession(),
  })

  if (result.type === 'message') {
    return { type: 'text', value: result.value }
  }

  return {
    type: 'text',
    value: result.opened
      ? `Browser opened to manage extra usage. If it didn't open, visit: ${result.url}`
      : `Please visit ${result.url} to manage extra usage.`,
  }
}
