/**
 * Payloads of the file permission dialog, for the file tools and for sed
 * in-place edits.
 */
import { basename, relative } from 'path'
import React from 'react'
import { FileEditToolDiff } from '../components/FileEditToolDiff.js'
import { FileWriteToolDiff } from '../components/permissions/FileWritePermissionRequest/FileWriteToolDiff.js'
import { NotebookEditToolDiff } from '../components/permissions/NotebookEditPermissionRequest/NotebookEditToolDiff.js'
import { Box, Text } from '../ink.js'
import type { Tool } from '../Tool.js'
import {
  applySedSubstitution,
  type SedEditInfo,
} from '../tools/BashTool/sedEditParser.js'
import { FileEditTool } from '../tools/FileEditTool/FileEditTool.js'
import { FileReadTool } from '../tools/FileReadTool/FileReadTool.js'
import { FileWriteTool } from '../tools/FileWriteTool/FileWriteTool.js'
import { GlobTool } from '../tools/GlobTool/GlobTool.js'
import { GrepTool } from '../tools/GrepTool/GrepTool.js'
import { NotebookEditTool } from '../tools/NotebookEditTool/NotebookEditTool.js'
import { getLanguageName } from '../utils/cliHighlight.js'
import { getCwd } from '../utils/cwd.js'
import { isENOENT } from '../utils/errors.js'
import { readFileSync } from '../utils/fileRead.js'
import {
  getFsImplementation,
  safeResolvePath,
} from '../utils/fsOperations.js'
import { expandPath } from '../utils/path.js'
import type { ThemeName } from '../utils/theme.js'
import type { CompletionType } from '../utils/unaryLogging.js'
import {
  buildPermissionPromptPayload,
  type PermissionPromptPayload,
  type PermissionPromptPayloadParams,
} from './permissionPromptPayload.js'

export type FilePermissionPayload = PermissionPromptPayload & {
  title: string
  subtitle?: string
  question: React.ReactNode
  content: React.ReactNode
  filePath: string
  operationType: 'read' | 'write'
  /** Where a write through a symlink lands */
  symlinkTarget: string | null
  showingDiffInIDE?: boolean
  ideName?: string
}

export type FileUnaryEvent = {
  completion_type: CompletionType
  language_name: string | Promise<string>
}

/** Whether the tool's permission is asked with the file permission dialog. */
export function isFilePermissionTool(tool: Tool): boolean {
  switch (tool as unknown) {
    case FileEditTool:
    case FileWriteTool:
    case NotebookEditTool:
    case GlobTool:
    case GrepTool:
    case FileReadTool:
      return true
    default:
      return false
  }
}

/** The file the tool works on, or null when it names none. */
export function getPermissionFilePath(
  tool: Tool,
  input: Record<string, unknown>,
): string | null {
  try {
    const withPath = tool as { getPath?: (input: unknown) => unknown }
    if (typeof withPath.getPath !== 'function') return null
    const path = withPath.getPath(input)
    return typeof path === 'string' && path !== '' ? path : null
  } catch {
    return null
  }
}

function getSymlinkTarget(
  filePath: string,
  operationType: 'read' | 'write',
): string | null {
  if (operationType === 'read') return null
  try {
    const expandedPath = expandPath(filePath)
    const fs = getFsImplementation()
    const { resolvedPath, isSymlink } = safeResolvePath(fs, expandedPath)
    return isSymlink ? resolvedPath : null
  } catch {
    return null
  }
}

// Title, subtitle, question and body of the dialog, per tool
function describeFileToolUse(
  tool: Tool,
  input: Record<string, unknown>,
  theme: ThemeName,
): Pick<FilePermissionPayload, 'title' | 'subtitle' | 'question' | 'content'> {
  const isEdit = tool === FileEditTool
  if (isEdit) {
    const parsed = FileEditTool.inputSchema.parse(input)
    return {
      title: 'Edit file',
      subtitle: relative(getCwd(), parsed.file_path),
      question: (
        <Text>
          Do you want to make this edit to{' '}
          <Text bold>{basename(parsed.file_path)}</Text>?
        </Text>
      ),
      content: (
        <FileEditToolDiff
          file_path={parsed.file_path}
          edits={[
            {
              old_string: parsed.old_string,
              new_string: parsed.new_string,
              replace_all: parsed.replace_all || false,
            },
          ]}
        />
      ),
    }
  }
  if (tool === FileWriteTool) {
    const parsed = FileWriteTool.inputSchema.parse(input)
    let oldContent = ''
    let fileExists = false
    try {
      oldContent = readFileSync(parsed.file_path)
      fileExists = true
    } catch (error) {
      if (!isENOENT(error)) throw error
    }
    const action = fileExists ? 'overwrite' : 'create'
    return {
      title: fileExists ? 'Overwrite file' : 'Create file',
      subtitle: relative(getCwd(), parsed.file_path),
      question: (
        <Text>
          Do you want to {action}{' '}
          <Text bold>{basename(parsed.file_path)}</Text>?
        </Text>
      ),
      content: (
        <FileWriteToolDiff
          file_path={parsed.file_path}
          content={parsed.content}
          fileExists={fileExists}
          oldContent={oldContent}
        />
      ),
    }
  }
  if (tool === NotebookEditTool) {
    const parsed = NotebookEditTool.inputSchema.parse(input)
    const action =
      parsed.edit_mode === 'insert'
        ? 'insert this cell into'
        : parsed.edit_mode === 'delete'
          ? 'delete this cell from'
          : 'make this edit to'
    return {
      title: 'Edit notebook',
      subtitle: undefined,
      question: (
        <Text>
          Do you want to {action}{' '}
          <Text bold>{basename(parsed.notebook_path)}</Text>?
        </Text>
      ),
      content: (
        <NotebookEditToolDiff
          notebook_path={parsed.notebook_path}
          cell_id={parsed.cell_id}
          new_source={parsed.new_source}
          cell_type={parsed.cell_type}
          edit_mode={parsed.edit_mode}
          verbose={true}
          width={120}
        />
      ),
    }
  }
  const title = `${tool.isReadOnly(input as never) ? 'Read' : 'Edit'} file`
  const userFacingName = tool.userFacingName(input as never)
  const rendered = tool.renderToolUseMessage(input as never, {
    theme,
    verbose: true,
  })
  return {
    title,
    subtitle: undefined,
    question: 'Do you want to proceed?',
    content: (
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Text>
          {userFacingName}({rendered})
        </Text>
      </Box>
    ),
  }
}

export function buildFilePermissionDescriptor(
  params: PermissionPromptPayloadParams & { filePath: string },
): FilePermissionPayload {
  const payload = buildPermissionPromptPayload(params)
  const tool = params.tool
  if (!isFilePermissionTool(tool)) {
    throw new Error(
      `buildFilePermissionDescriptor called with non-file tool: ${params.tool.name}`,
    )
  }
  const operationType = tool.isReadOnly(params.input as never)
    ? 'read'
    : 'write'
  const { title, subtitle, question, content } = describeFileToolUse(
    tool,
    params.input,
    params.theme,
  )
  const symlinkTarget = getSymlinkTarget(params.filePath, operationType)
  return {
    ...payload,
    title,
    subtitle,
    question,
    content,
    filePath: params.filePath,
    operationType,
    symlinkTarget,
  }
}

/** The unary event of the permission dialog of a file tool. */
export function getFileToolUnaryEvent(
  tool: Tool,
  input: Record<string, unknown>,
  filePath: string,
): FileUnaryEvent {
  if (tool === FileEditTool) {
    return {
      completion_type: 'str_replace_single',
      language_name: getLanguageName(filePath),
    }
  }
  if (tool === FileWriteTool) {
    return {
      completion_type: 'write_file_single',
      language_name: getLanguageName(filePath),
    }
  }
  if (tool === NotebookEditTool) {
    return {
      completion_type: 'tool_use_single',
      language_name: input.cell_type === 'markdown' ? 'markdown' : 'python',
    }
  }
  return {
    completion_type: 'tool_use_single',
    language_name: getLanguageName(filePath),
  }
}

/**
 * The file permission payload of a sed in-place edit: the new content is
 * computed up front and passed on as input._simulatedSedEdit.
 */
export function buildSedEditPermissionDescriptor(
  params: PermissionPromptPayloadParams & { sedInfo: SedEditInfo },
): FilePermissionPayload {
  const payload = buildPermissionPromptPayload(params)
  const { filePath } = params.sedInfo
  let oldContent = ''
  let fileExists = false
  try {
    oldContent = readFileSync(filePath)
    fileExists = true
  } catch (error) {
    if (!isENOENT(error)) throw error
  }
  const newContent = applySedSubstitution(oldContent, params.sedInfo)
  const edits =
    oldContent === newContent
      ? []
      : [
          {
            old_string: oldContent,
            new_string: newContent,
            replace_all: false,
          },
        ]
  const noChangesMessage = fileExists
    ? 'Pattern did not match any content'
    : 'File does not exist'
  const symlinkTarget = getSymlinkTarget(filePath, 'write')
  const input = {
    ...params.input,
    _simulatedSedEdit: { filePath, newContent },
  }
  return {
    ...payload,
    input,
    title: 'Edit file',
    subtitle: relative(getCwd(), filePath),
    question: (
      <Text>
        Do you want to make this edit to <Text bold>{basename(filePath)}</Text>?
      </Text>
    ),
    content:
      edits.length > 0 ? (
        <FileEditToolDiff file_path={filePath} edits={edits} />
      ) : (
        <Text dimColor>{noChangesMessage}</Text>
      ),
    filePath,
    operationType: 'write',
    symlinkTarget,
  }
}

export function getSedEditUnaryEvent(filePath: string): FileUnaryEvent {
  return {
    completion_type: 'str_replace_single',
    language_name: getLanguageName(filePath),
  }
}
