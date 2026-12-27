import chalk from 'chalk'
import { stripAnsi } from '../ink/stripAnsi.js'
import { supportsHyperlinks } from '../ink/supports-hyperlinks.js'
import { isLightTheme, type ThemeName } from './theme.js'

// OSC 8 hyperlink escape sequences
// Format: \e]8;;URL\e\\TEXT\e]8;;\e\\
// Using \x07 (BEL) as terminator which is more widely supported
export const OSC8_START = '\x1b]8;;'
export const OSC8_END = '\x07'

type HyperlinkOptions = {
  supportsHyperlinks?: boolean
  /** Theme the link color is picked for */
  themeName?: ThemeName
}

/**
 * Create a clickable hyperlink using OSC 8 escape sequences.
 * Falls back to plain text if the terminal doesn't support hyperlinks.
 *
 * @param url - The URL to link to
 * @param content - Optional content to display as the link text.
 *                  If provided and hyperlinks are supported, this text is shown as a clickable link.
 *                  If hyperlinks are not supported, it is shown as `content (url)`, unless it is
 *                  just the URL, with or without its http(s) scheme; then only the URL is shown.
 * @param options - Theme name for the link color, and an optional override for
 *                  testing (supportsHyperlinks)
 */
export function createHyperlink(
  url: string,
  content?: string,
  options?: HyperlinkOptions,
): string {
  const hasSupport = options?.supportsHyperlinks ?? supportsHyperlinks()
  if (!hasSupport) {
    if (content !== undefined) {
      const label = stripAnsi(content)
      if (
        label !== url &&
        url !== `http://${label}` &&
        url !== `https://${label}`
      ) {
        return `${content} (${url})`
      }
    }
    return url
  }

  // Apply basic ANSI color - wrapAnsi preserves this across line breaks
  // RGB colors (like theme colors) are NOT preserved by wrapAnsi with OSC 8.
  // Blue on light themes, bright blue otherwise (also with no theme name)
  const isLight = options?.themeName ? isLightTheme(options.themeName) : false
  const color = isLight ? chalk.blue : chalk.blueBright
  const displayText = content ?? url
  const coloredText = color(displayText)
  return `${OSC8_START}${url}${OSC8_END}${coloredText}${OSC8_START}${OSC8_END}`
}
