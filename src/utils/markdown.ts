import chalk from 'chalk'
import { marked, type Token, Tokenizer, type Tokens } from 'marked'
import { color } from '../components/design-system/color.js'
import { BLOCKQUOTE_BAR } from '../constants/figures.js'
import { stringWidth } from '../ink/stringWidth.js'
import { stripAnsi } from '../ink/stripAnsi.js'
import { supportsHyperlinks } from '../ink/supports-hyperlinks.js'
import type { CliHighlight } from './cliHighlight.js'
import { logForDebugging } from './debug.js'
import { getCachedRepositoryHost } from './detectRepository.js'
import { createHyperlink } from './hyperlink.js'
import { stripPromptXMLTags } from './messages.js'
import type { ThemeName } from './theme.js'

// Use \n unconditionally — os.EOL is \r\n on Windows, and the extra \r
// breaks the character-to-segment mapping in applyStylesToWrappedText,
// causing styled text to shift right.
const EOL = '\n'

let markedConfigured = false

export function configureMarked(): void {
  if (markedConfigured) return
  markedConfigured = true

  const tableTokenizer = Tokenizer.prototype.table
  // Disable strikethrough parsing - the model often uses ~ for "approximate"
  // (e.g., ~100) and rarely intends actual strikethrough formatting
  marked.use({
    tokenizer: {
      del() {
        return undefined
      },
      // Escape pipes inside inline code spans before the built-in tokenizer
      // splits rows into cells; keep `raw` as the original text.
      table(src) {
        const cap = this.rules.block.table.exec(src)
        if (!cap) return undefined
        const raw = cap[0],
          escaped = raw.split('\n').map(escapePipesInCodeSpans).join('\n')
        if (escaped === raw) return tableTokenizer.call(this, src)
        const token = tableTokenizer.call(this, escaped + src.slice(raw.length))
        if (token) token.raw = raw
        return token
      },
    },
  })
}

export function applyMarkdown(
  content: string,
  theme: ThemeName,
  highlight: CliHighlight | null = null,
): string {
  configureMarked()
  return marked
    .lexer(stripPromptXMLTags(content))
    .map(_ => formatToken(_, theme, 0, null, null, highlight))
    .join('')
    .trim()
}

export function formatToken(
  token: Token,
  theme: ThemeName,
  listDepth = 0,
  orderedListNumber: number | null = null,
  parent: Token | null = null,
  highlight: CliHighlight | null = null,
  inListItem = false,
  linkCap: boolean = supportsHyperlinks(),
): string {
  switch (token.type) {
    case 'blockquote': {
      const inner = (token.tokens ?? [])
        .map(_ => formatToken(_, theme, 0, null, null, highlight, false, linkCap))
        .join('')
      // Prefix each line with a dim vertical bar. Keep text italic but at
      // normal brightness — chalk.dim is nearly invisible on dark themes.
      const bar = chalk.dim(BLOCKQUOTE_BAR)
      return inner
        .split(EOL)
        .map(line =>
          stripAnsi(line).trim() ? `${bar} ${chalk.italic(line)}` : line,
        )
        .join(EOL)
    }
    case 'code': {
      if (!highlight) {
        return token.text + EOL
      }
      let language = 'plaintext'
      if (token.lang) {
        if (highlight.supportsLanguage(token.lang)) {
          language = token.lang
        } else {
          logForDebugging(
            `Language not supported while highlighting code, falling back to plaintext: ${token.lang}`,
          )
        }
      }
      return highlight.highlight(token.text, { language }) + EOL
    }
    case 'codespan': {
      // inline code
      return color('permission', theme)(token.text)
    }
    case 'em':
      return chalk.italic(
        (token.tokens ?? [])
          .map(_ =>
            formatToken(
              _,
              theme,
              0,
              null,
              parent,
              highlight,
              inListItem,
              linkCap,
            ),
          )
          .join(''),
      )
    case 'strong':
      return chalk.bold(
        (token.tokens ?? [])
          .map(_ =>
            formatToken(
              _,
              theme,
              0,
              null,
              parent,
              highlight,
              inListItem,
              linkCap,
            ),
          )
          .join(''),
      )
    case 'heading':
      switch (token.depth) {
        case 1: // h1
          return (
            chalk.bold.italic.underline(
              (token.tokens ?? [])
                .map(_ => formatToken(_, theme, 0, null, null, highlight, false, linkCap))
                .join(''),
            ) +
            EOL +
            EOL
          )
        case 2: // h2
          return (
            chalk.bold(
              (token.tokens ?? [])
                .map(_ => formatToken(_, theme, 0, null, null, highlight, false, linkCap))
                .join(''),
            ) +
            EOL +
            EOL
          )
        default: // h3+
          return (
            chalk.bold(
              (token.tokens ?? [])
                .map(_ => formatToken(_, theme, 0, null, null, highlight, false, linkCap))
                .join(''),
            ) +
            EOL +
            EOL
          )
      }
    case 'hr':
      return '---'
    case 'image':
      return token.href
    case 'link': {
      // Prevent mailto links from being displayed as clickable links
      if (token.href.startsWith('mailto:')) {
        // Extract email from mailto: link and display as plain text
        const email = token.href.replace(/^mailto:/, '')
        return email
      }
      // Extract display text from the link's child tokens
      const linkText = (token.tokens ?? [])
        .map(_ =>
          formatToken(_, theme, 0, null, token, highlight, false, linkCap),
        )
        .join('')
      const plainLinkText = stripAnsi(linkText)
      // If the link has meaningful display text (different from the URL),
      // show it as a clickable hyperlink. In terminals that support OSC 8,
      // users see the text and can hover/click to see the URL.
      if (plainLinkText && plainLinkText !== token.href) {
        return createHyperlink(token.href, linkText, {
          themeName: theme,
          supportsHyperlinks: linkCap,
        })
      }
      // When the display text matches the URL (or is empty), just show the URL
      return createHyperlink(token.href, undefined, {
        themeName: theme,
        supportsHyperlinks: linkCap,
      })
    }
    case 'list': {
      return token.items
        .map((_: Token, index: number) =>
          formatToken(
            _,
            theme,
            listDepth,
            token.ordered ? token.start + index : null,
            token,
            highlight,
            false,
            linkCap,
          ),
        )
        .join('')
    }
    case 'list_item':
      return (token.tokens ?? [])
        .map(_ => {
          const rendered = formatToken(
            _,
            theme,
            listDepth + 1,
            orderedListNumber,
            token,
            highlight,
            false,
            linkCap,
          )
          // Code blocks, quotes and rules are not indented with the list, so
          // copying them picks up no leading spaces
          if (
            _.type === 'code' ||
            _.type === 'blockquote' ||
            _.type === 'hr'
          ) {
            return rendered
          }
          return `${'  '.repeat(listDepth)}${rendered}`
        })
        .join('')
    case 'paragraph':
      return (
        (token.tokens ?? [])
          .map(_ => formatToken(_, theme, 0, null, null, highlight, false, linkCap))
          .join('') + EOL
      )
    case 'space':
      return EOL
    case 'br':
      return EOL
    case 'text':
      if (parent?.type === 'link') {
        // Already inside a markdown link — the link handler will wrap this
        // in an OSC 8 hyperlink. Linkifying here would nest a second OSC 8
        // sequence, and terminals honor the innermost one, overriding the
        // link's actual href.
        return token.text
      }
      if (parent?.type === 'list_item') {
        const text = token.tokens
          ? token.tokens
              .map(_ =>
                formatToken(
                  _,
                  theme,
                  listDepth,
                  orderedListNumber,
                  token,
                  highlight,
                  true,
                  linkCap,
                ),
              )
              .join('')
          : keepNumberWithPreviousWord(
              linkifyIssueReferences(token.text, theme, linkCap),
            )
        return `${orderedListNumber === null ? '-' : getListNumber(listDepth, orderedListNumber) + '.'} ${text}${EOL}`
      }
      return inListItem
        ? keepNumberWithPreviousWord(
            linkifyIssueReferences(token.text, theme, linkCap),
          )
        : linkifyIssueReferences(token.text, theme, linkCap)
    case 'table': {
      const tableToken = token as Tokens.Table

      // Helper function to get the text content that will be displayed (after stripAnsi)
      function getDisplayText(tokens: Token[] | undefined): string {
        return stripAnsi(
          tokens
            ?.map(_ => formatToken(_, theme, 0, null, null, highlight, false, linkCap))
            .join('') ?? '',
        )
      }

      // Determine column widths based on displayed content (without formatting)
      const columnWidths = tableToken.header.map((header, index) => {
        let maxWidth = stringWidth(getDisplayText(header.tokens))
        for (const row of tableToken.rows) {
          const cellLength = stringWidth(getDisplayText(row[index]?.tokens))
          maxWidth = Math.max(maxWidth, cellLength)
        }
        return Math.max(maxWidth, 3) // Minimum width of 3
      })

      // Format header row
      let tableOutput = '| '
      tableToken.header.forEach((header, index) => {
        const content =
          header.tokens
            ?.map(_ => formatToken(_, theme, 0, null, null, highlight, false, linkCap))
            .join('') ?? ''
        const displayText = getDisplayText(header.tokens)
        const width = columnWidths[index]!
        const align = tableToken.align?.[index]
        tableOutput +=
          padAligned(content, stringWidth(displayText), width, align) + ' | '
      })
      tableOutput = tableOutput.trimEnd() + EOL

      // Add separator row
      tableOutput += '|'
      columnWidths.forEach(width => {
        // Always use dashes, don't show alignment colons in the output
        const separator = '-'.repeat(width + 2) // +2 for spaces on each side
        tableOutput += separator + '|'
      })
      tableOutput += EOL

      // Format data rows
      tableToken.rows.forEach(row => {
        tableOutput += '| '
        row.forEach((cell, index) => {
          const content =
            cell.tokens
              ?.map(_ => formatToken(_, theme, 0, null, null, highlight, false, linkCap))
              .join('') ?? ''
          const displayText = getDisplayText(cell.tokens)
          const width = columnWidths[index]!
          const align = tableToken.align?.[index]
          tableOutput +=
            padAligned(content, stringWidth(displayText), width, align) + ' | '
        })
        tableOutput = tableOutput.trimEnd() + EOL
      })

      return tableOutput + EOL
    }
    case 'escape':
      // Markdown escape: \) → ), \\ → \, etc.
      return token.text
    case 'def':
    case 'del':
    case 'html':
      // These token types are not rendered
      return ''
  }
  return ''
}

/**
 * Backslash-escape `|` inside the inline code spans of a table row, unless it
 * is already escaped.
 */
function escapePipesInCodeSpans(line: string): string {
  if (!line.includes('`') || !line.includes('|')) return line
  let result = ''
  let i = 0
  while (i < line.length) {
    if (line[i] !== '`') {
      result += line[i++]
      continue
    }
    let fence = 0
    while (line[i + fence] === '`') fence++
    const ticks = line.slice(i, i + fence)
    let scan = i + fence
    let close = -1
    while (scan < line.length) {
      if (line[scan] !== '`') {
        scan++
        continue
      }
      let run = 0
      while (line[scan + run] === '`') run++
      if (run === fence) {
        close = scan
        break
      }
      scan += run
    }
    if (close === -1) {
      result += ticks
      i += fence
      continue
    }
    result += ticks
    for (let j = i + fence; j < close; j++) {
      const ch = line[j]!
      if (ch !== '|') {
        result += ch
        continue
      }
      let backslashes = 0
      while (line[j - 1 - backslashes] === '\\') backslashes++
      result += backslashes % 2 === 0 ? '\\|' : '|'
    }
    result += ticks
    i = close + fence
  }
  return result
}

// Matches owner/repo#NNN style GitHub issue/PR references. The qualified form
// is unambiguous — bare #NNN was removed because it guessed the current repo
// and was wrong whenever the assistant discussed a different one.
// Owner segment disallows dots (GitHub usernames are alphanumerics + hyphens
// only) so hostnames like docs.github.io/guide#42 don't false-positive. Repo
// segment allows dots (e.g. cc.kurs.web). Lookbehind is avoided — it defeats
// YARR JIT in JSC.
const ISSUE_REF_PATTERN =
  /(^|[^\w./-])([A-Za-z0-9][\w-]*\/[A-Za-z0-9][\w.-]*)#(\d+)\b/g

// Remotes on these hosts link issue references to github.com
const NON_GITHUB_HOSTS = new Set([
  'gitlab.com',
  'bitbucket.org',
  'codeberg.org',
  'gitea.com',
  'git.sr.ht',
  'dev.azure.com',
])

/**
 * Replaces owner/repo#123 references with clickable hyperlinks to the issue on
 * the current repository's host (github.com when it is unknown or not a
 * GitHub host).
 */
function linkifyIssueReferences(
  text: string,
  themeName: ThemeName,
  linkCap: boolean = supportsHyperlinks(),
): string {
  if (!linkCap) {
    return text
  }
  const repoHost = getCachedRepositoryHost()
  const host =
    repoHost && !NON_GITHUB_HOSTS.has(repoHost) ? repoHost : 'github.com'
  return text.replace(
    ISSUE_REF_PATTERN,
    (_match, prefix, repo, num) =>
      prefix +
      createHyperlink(
        `https://${host}/${repo}/issues/${num}`,
        `${repo}#${num}`,
        { themeName, supportsHyperlinks: linkCap },
      ),
  )
}

function numberToLetter(n: number): string {
  let result = ''
  while (n > 0) {
    n--
    result = String.fromCharCode(97 + (n % 26)) + result
    n = Math.floor(n / 26)
  }
  return result
}

const ROMAN_VALUES: ReadonlyArray<[number, string]> = [
  [1000, 'm'],
  [900, 'cm'],
  [500, 'd'],
  [400, 'cd'],
  [100, 'c'],
  [90, 'xc'],
  [50, 'l'],
  [40, 'xl'],
  [10, 'x'],
  [9, 'ix'],
  [5, 'v'],
  [4, 'iv'],
  [1, 'i'],
]

function numberToRoman(n: number): string {
  let result = ''
  for (const [value, numeral] of ROMAN_VALUES) {
    while (n >= value) {
      result += numeral
      n -= value
    }
  }
  return result
}

/**
 * Replaces the space before a short number followed by "." or ")" with a
 * no-break space, so the number does not wrap onto a line of its own.
 */
function keepNumberWithPreviousWord(text: string): string {
  return text.replace(/ (\d{1,9}[.)])(?!\w)/g, '\u00a0$1')
}

function getListNumber(listDepth: number, orderedListNumber: number): string {
  switch (listDepth) {
    case 0:
    case 1:
      return orderedListNumber.toString()
    case 2:
      return numberToLetter(orderedListNumber)
    case 3:
      return numberToRoman(orderedListNumber)
    default:
      return orderedListNumber.toString()
  }
}

/**
 * Pad `content` to `targetWidth` according to alignment. `displayWidth` is the
 * visible width of `content` (caller computes this, e.g. via stringWidth on
 * stripAnsi'd text, so ANSI codes in `content` don't affect padding).
 */
export function padAligned(
  content: string,
  displayWidth: number,
  targetWidth: number,
  align: 'left' | 'center' | 'right' | null | undefined,
): string {
  const padding = Math.max(0, targetWidth - displayWidth)
  if (align === 'center') {
    const leftPad = Math.floor(padding / 2)
    return ' '.repeat(leftPad) + content + ' '.repeat(padding - leftPad)
  }
  if (align === 'right') {
    return ' '.repeat(padding) + content
  }
  return content + ' '.repeat(padding)
}
