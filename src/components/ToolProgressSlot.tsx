import * as React from 'react'
import type { ToolProgressEvent } from '../Tool.js'
import { BackgroundHint } from '../tools/BashTool/UI.js'

/** A progress slot a tool pushed via emitToolProgress (clear removes the slot). */
export type ToolProgressSlotItem = Exclude<ToolProgressEvent, { kind: 'clear' }>

type ToolProgressRenderers = {
  [K in ToolProgressSlotItem['kind']]: (
    item: Extract<ToolProgressSlotItem, { kind: K }>,
  ) => React.ReactNode
}

// REPL renders these per toolUseId when no toolJSX is showing; every kind
// except background_hint renders null.
const TOOL_PROGRESS_RENDERERS: ToolProgressRenderers = {
  background_hint: () => <BackgroundHint />,
  bash_mode_progress: () => null,
  it2_setup_prompt: () => null,
  computer_use_approval: () => null,
  agent_progress: () => null,
}

export function renderToolProgress(
  item: ToolProgressSlotItem,
): React.ReactNode {
  switch (item.kind) {
    case 'background_hint':
      return TOOL_PROGRESS_RENDERERS.background_hint(item)
    case 'bash_mode_progress':
      return TOOL_PROGRESS_RENDERERS.bash_mode_progress(item)
    case 'it2_setup_prompt':
      return TOOL_PROGRESS_RENDERERS.it2_setup_prompt(item)
    case 'computer_use_approval':
      return TOOL_PROGRESS_RENDERERS.computer_use_approval(item)
    case 'agent_progress':
      return TOOL_PROGRESS_RENDERERS.agent_progress(item)
    default: {
      const _exhaustive: never = item
      return null
    }
  }
}
