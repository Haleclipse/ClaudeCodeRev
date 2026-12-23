import { spawnSync } from 'child_process'
import {
  expandPastedTextRefs,
  formatPastedTextRef,
  getPastedTextRefNumLines,
} from '../history.js'
import instances from '../ink/instances.js'
import type { PastedContent } from './config.js'
import { classifyGuiEditor, getExternalEditor } from './editor.js'
import { getFsImplementation } from './fsOperations.js'
import { toIDEDisplayName } from './ide.js'
import { writeFileSync_DEPRECATED } from './slowOperations.js'
import { generateTempFilePath } from './tempfile.js'

// Map of editor command overrides (e.g., to add wait flags)
const EDITOR_OVERRIDES: Record<string, string> = {
  code: 'code -w', // VS Code: wait for file to be closed
  subl: 'subl --wait', // Sublime Text: wait for file to be closed
}

// Marks the end of the block of Claude's last response in the editor buffer;
// everything up to and including this line is dropped on save
const CONTEXT_SEPARATOR =
  '# ─── Write your reply below this line ──────────────────────────'
const MAX_CONTEXT_LINES = 50

function isGuiEditor(editor: string): boolean {
  return classifyGuiEditor(editor) !== undefined
}

export type EditorResult = {
  content: string | null
  error?: string
}

// sync IO: called from sync context (React components, sync command handlers)
export function editFileInEditor(filePath: string): EditorResult {
  const fs = getFsImplementation()
  const inkInstance = instances.get(process.stdout)
  if (!inkInstance) {
    throw new Error('Ink instance not found - cannot pause rendering')
  }

  const editor = getExternalEditor()
  if (!editor) {
    return { content: null }
  }

  try {
    fs.statSync(filePath)
  } catch {
    return { content: null }
  }

  const useAlternateScreen = !isGuiEditor(editor)

  if (useAlternateScreen) {
    // Terminal editors (vi, nano, etc.) take over the terminal. Delegate to
    // Ink's alt-screen-aware handoff so fullscreen mode (where <AlternateScreen>
    // already entered alt screen) doesn't get knocked back to the main buffer
    // by a hardcoded ?1049l. enterAlternateScreen() internally calls pause()
    // and suspendStdin(); exitAlternateScreen() undoes both and resets frame
    // state so the next render writes from scratch.
    inkInstance.enterAlternateScreen()
  } else {
    // GUI editors (code, subl, etc.) open in a separate window — just pause
    // Ink and release stdin while they're open.
    inkInstance.pause()
    inkInstance.suspendStdin()
  }

  try {
    // Use override command if available, otherwise use the editor as-is
    const editorCommand = EDITOR_OVERRIDES[editor] ?? editor
    const parts = editorCommand.split(' ')
    const executable = parts[0] ?? editorCommand
    const args = parts.slice(1)
    let result
    if (process.platform === 'win32') {
      result = spawnSync(`${editorCommand} "${filePath}"`, {
        stdio: 'inherit',
        shell: true,
      })
    } else {
      result = spawnSync(executable, [...args, filePath], {
        stdio: 'inherit',
      })
    }
    if (
      result.error ||
      result.signal ||
      (result.status !== null && result.status !== 0)
    ) {
      const editorName = toIDEDisplayName(editor)
      return {
        content: null,
        error: result.error
          ? `Couldn't open ${editorName} — ${result.error.message}`
          : result.signal
            ? `${editorName} closed unexpectedly (${result.signal})`
            : `${editorName} quit unexpectedly (exit code ${result.status})`,
      }
    }

    // Read the edited content
    const editedContent = fs.readFileSync(filePath, { encoding: 'utf-8' })
    return { content: editedContent }
  } catch {
    return { content: null }
  } finally {
    if (useAlternateScreen) {
      inkInstance.exitAlternateScreen()
    } else {
      inkInstance.resumeStdin()
      inkInstance.resume()
    }
  }
}

/**
 * Re-collapse expanded pasted text by finding content that matches
 * pastedContents and replacing it with references.
 */
function recollapsePastedContent(
  editedPrompt: string,
  originalPrompt: string,
  pastedContents: Record<number, PastedContent>,
): string {
  let collapsed = editedPrompt

  // Find pasted content in the edited text and re-collapse it
  for (const [id, content] of Object.entries(pastedContents)) {
    if (content.type === 'text') {
      const pasteId = parseInt(id)
      const contentStr = content.content

      // Check if this exact content exists in the edited prompt
      const contentIndex = collapsed.indexOf(contentStr)
      if (contentIndex !== -1) {
        // Replace with reference
        const numLines = getPastedTextRefNumLines(contentStr)
        const ref = formatPastedTextRef(pasteId, numLines)
        collapsed =
          collapsed.slice(0, contentIndex) +
          ref +
          collapsed.slice(contentIndex + contentStr.length)
      }
    }
  }

  return collapsed
}

/**
 * Comment block shown above the prompt in the editor: Claude's last response,
 * each line prefixed with `# `, keeping only the last MAX_CONTEXT_LINES lines.
 */
function buildEditorContextBlock(lastResponse: string): string {
  let lines = lastResponse.split('\n')
  if (lines.length > MAX_CONTEXT_LINES) {
    lines = lines.slice(-MAX_CONTEXT_LINES)
    lines.unshift('… (earlier output truncated)')
  }
  const quoted = lines.map(line => (line ? `# ${line}` : '#')).join('\n')
  return (
    "# ─── Claude's last response (for reference; removed on save) ───\n" +
    `${quoted}\n${CONTEXT_SEPARATOR}\n\n`
  )
}

function stripEditorContextBlock(text: string): string {
  const index = text.indexOf(CONTEXT_SEPARATOR)
  if (index === -1) return text
  return text
    .slice(index + CONTEXT_SEPARATOR.length)
    .replace(/^\r?\n\r?\n?/, '')
}

// sync IO: called from sync context (React components, sync command handlers)
export function editPromptInEditor(
  currentPrompt: string,
  pastedContents?: Record<number, PastedContent>,
  lastResponseContext?: string,
): EditorResult {
  const fs = getFsImplementation()
  const tempFile = generateTempFilePath()

  try {
    // Expand any pasted text references before editing
    const expandedPrompt = pastedContents
      ? expandPastedTextRefs(currentPrompt, pastedContents)
      : currentPrompt

    // Optionally put Claude's last response above the prompt as a comment block
    const fileContent = lastResponseContext
      ? buildEditorContextBlock(lastResponseContext) + expandedPrompt
      : expandedPrompt

    // Write expanded prompt to temp file
    writeFileSync_DEPRECATED(tempFile, fileContent, {
      encoding: 'utf-8',
      flush: true,
    })

    // Delegate to editFileInEditor
    const result = editFileInEditor(tempFile)

    if (result.content === null) {
      return result
    }

    let finalContent = result.content

    // Drop the comment block if one was written
    if (lastResponseContext) {
      finalContent = stripEditorContextBlock(finalContent)
    }

    // Trim a single trailing newline if present (common editor behavior)
    if (finalContent.endsWith('\n') && !finalContent.endsWith('\n\n')) {
      finalContent = finalContent.slice(0, -1)
    }

    // Re-collapse pasted content if it wasn't edited
    if (pastedContents) {
      finalContent = recollapsePastedContent(
        finalContent,
        currentPrompt,
        pastedContents,
      )
    }

    return { content: finalContent }
  } finally {
    // Clean up temp file
    try {
      fs.unlinkSync(tempFile)
    } catch {
      // Ignore cleanup errors
    }
  }
}
