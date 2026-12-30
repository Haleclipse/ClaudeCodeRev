/**
 * Which tools have their own permission UI in the confirm queue
 * (permissionComponentForTool); the others use the dialog channel.
 */
import { feature } from 'bun:bundle'
import type { Tool } from '../../Tool.js'
import { AskUserQuestionTool } from '../../tools/AskUserQuestionTool/AskUserQuestionTool.js'
import { BashTool } from '../../tools/BashTool/BashTool.js'
import { EnterPlanModeTool } from '../../tools/EnterPlanModeTool/EnterPlanModeTool.js'
import { ExitPlanModeV2Tool } from '../../tools/ExitPlanModeTool/ExitPlanModeV2Tool.js'
import { FileEditTool } from '../../tools/FileEditTool/FileEditTool.js'
import { FileReadTool } from '../../tools/FileReadTool/FileReadTool.js'
import { FileWriteTool } from '../../tools/FileWriteTool/FileWriteTool.js'
import { GlobTool } from '../../tools/GlobTool/GlobTool.js'
import { GrepTool } from '../../tools/GrepTool/GrepTool.js'
import { NotebookEditTool } from '../../tools/NotebookEditTool/NotebookEditTool.js'
import { PowerShellTool } from '../../tools/PowerShellTool/PowerShellTool.js'
import { SkillTool } from '../../tools/SkillTool/SkillTool.js'
import { WebFetchTool } from '../../tools/WebFetchTool/WebFetchTool.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const ReviewArtifactTool = feature('REVIEW_ARTIFACT')
  ? (
      require('../../tools/ReviewArtifactTool/ReviewArtifactTool.js') as typeof import('../../tools/ReviewArtifactTool/ReviewArtifactTool.js')
    ).ReviewArtifactTool
  : null

const WorkflowTool = feature('WORKFLOW_SCRIPTS')
  ? (
      require('../../tools/WorkflowTool/WorkflowTool.js') as typeof import('../../tools/WorkflowTool/WorkflowTool.js')
    ).WorkflowTool
  : null

const MonitorTool = feature('MONITOR_TOOL')
  ? (
      require('../../tools/MonitorTool/MonitorTool.js') as typeof import('../../tools/MonitorTool/MonitorTool.js')
    ).MonitorTool
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

export function hasDedicatedPermissionUI(tool: Tool): boolean {
  switch (tool as unknown) {
    case FileEditTool:
    case FileWriteTool:
    case BashTool:
    case PowerShellTool:
    case WebFetchTool:
    case NotebookEditTool:
    case ExitPlanModeV2Tool:
    case EnterPlanModeTool:
    case SkillTool:
    case AskUserQuestionTool:
    case GlobTool:
    case GrepTool:
    case FileReadTool:
      return true
    case ReviewArtifactTool:
    case WorkflowTool:
    case MonitorTool:
      return true
    default:
      return false
  }
}
