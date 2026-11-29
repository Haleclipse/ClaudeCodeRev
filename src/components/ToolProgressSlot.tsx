import { BashModeProgress } from './BashModeProgress.js'
import { renderToolUseProgressMessage } from '../tools/AgentTool/UI.js'
import * as React from 'react'
import type { ToolProgressEvent, Tools } from '../Tool.js'
import { BackgroundHint } from '../tools/BashTool/UI.js'

/** A progress slot a tool pushed via emitToolProgress (clear removes the slot). */
export type ToolProgressSlotItem = Exclude<ToolProgressEvent, { kind: 'clear' }>

type ToolProgressRenderContext = {
  tools: Tools
  verbose: boolean
}

type ToolProgressRenderers = {
  [K in ToolProgressSlotItem['kind']]: (
    item: Extract<ToolProgressSlotItem, { kind: K }>,
    ctx: ToolProgressRenderContext,
  ) => React.ReactNode
}

// REPL renders these per toolUseId when no toolJSX is showing;
// it2_setup_prompt and computer_use_approval render null.
const TOOL_PROGRESS_RENDERERS: ToolProgressRenderers = {
  background_hint: () => <BackgroundHint />,
  bash_mode_progress: item => (
    <BashModeProgress
      input={item.input}
      progress={item.progress}
      verbose={item.verbose}
    />
  ),
  agent_progress: (item, { tools, verbose }) =>
    renderToolUseProgressMessage(item.progressMessages, { tools, verbose }),
  it2_setup_prompt: () => null,
  computer_use_approval: () => null,
}

export function renderToolProgress(
  item: ToolProgressSlotItem,
  ctx: ToolProgressRenderContext,
): React.ReactNode {
  switch (item.kind) {
    case 'background_hint':
      return TOOL_PROGRESS_RENDERERS.background_hint(item, ctx)
    case 'bash_mode_progress':
      return TOOL_PROGRESS_RENDERERS.bash_mode_progress(item, ctx)
    case 'it2_setup_prompt':
      return TOOL_PROGRESS_RENDERERS.it2_setup_prompt(item, ctx)
    case 'computer_use_approval':
      return TOOL_PROGRESS_RENDERERS.computer_use_approval(item, ctx)
    case 'agent_progress':
      return TOOL_PROGRESS_RENDERERS.agent_progress(item, ctx)
    default: {
      const _exhaustive: never = item
      return null
    }
  }
}
