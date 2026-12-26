import type { LocalCommandResult } from '../../types/command.js'
import { openBrowser } from '../../utils/browser.js'

export async function call(): Promise<LocalCommandResult> {
  if (await openBrowser('https://www.youtube.com/live/AUQKjgKQF7w')) {
    return { type: 'text', value: 'Opening Claude FM in your browser…' }
  }
  return {
    type: 'text',
    value:
      "Couldn't open the browser. Listen at: https://www.youtube.com/live/AUQKjgKQF7w",
  }
}
