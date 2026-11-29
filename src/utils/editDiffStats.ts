import { FILE_EDIT_TOOL_NAME } from '../tools/FileEditTool/constants.js'
import { FILE_WRITE_TOOL_NAME } from '../tools/FileWriteTool/prompt.js'
import { NOTEBOOK_EDIT_TOOL_NAME } from '../tools/NotebookEditTool/constants.js'
import { countCharInString } from './stringUtils.js'

/** Tools whose input carries the edited text (Edit, Write, NotebookEdit). */
export const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  FILE_EDIT_TOOL_NAME,
  FILE_WRITE_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
])

function countLines(text: unknown): number {
  return typeof text === 'string' && text.length > 0
    ? countCharInString(text, '\n') + 1
    : 0
}

/** Lines added / removed by one edit-tool call, read from its input. */
export function countEditLines(
  toolName: string,
  input: unknown,
): { added: number; removed: number } {
  if (typeof input !== 'object' || input === null) {
    return { added: 0, removed: 0 }
  }
  const fields = input as Record<string, unknown>
  if (toolName === FILE_EDIT_TOOL_NAME) {
    return {
      added: countLines(fields.new_string),
      removed: countLines(fields.old_string),
    }
  }
  if (toolName === FILE_WRITE_TOOL_NAME) {
    return { added: countLines(fields.content), removed: 0 }
  }
  if (toolName === NOTEBOOK_EDIT_TOOL_NAME) {
    return { added: countLines(fields.new_source), removed: 0 }
  }
  return { added: 0, removed: 0 }
}
