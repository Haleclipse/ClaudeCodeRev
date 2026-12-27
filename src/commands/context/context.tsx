import { feature } from 'bun:bundle'
import * as React from 'react'
import type { LocalJSXCommandContext } from '../../commands.js'
import { ContextVisualization } from '../../components/ContextVisualization.js'
import { getRemoteSessionHandle } from '../../remote/remoteSessionHandle.js'
import { microcompactMessages } from '../../services/compact/microCompact.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import type { Message } from '../../types/message.js'
import {
  analyzeContextUsage,
  type ContextData,
} from '../../utils/analyzeContext.js'
import { errorMessage } from '../../utils/errors.js'
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js'
import { getMessagesAfterCompactBoundary } from '../../utils/messages.js'
import { renderToAnsiString } from '../../utils/staticRender.js'
import { formatContextAsMarkdownTable } from './formatContextAsMarkdownTable.js'

/**
 * Apply the same context transforms query.ts does before the API call, so
 * /context shows what the model actually sees rather than the REPL's raw
 * history. Without projectView the token count overcounts by however much
 * was collapsed — user sees "180k, 3 spans collapsed" when the API sees 120k.
 */
function toApiView(messages: Message[]): Message[] {
  let view = getMessagesAfterCompactBoundary(messages)
  if (feature('CONTEXT_COLLAPSE')) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { projectView } =
      require('../../services/contextCollapse/operations.js') as typeof import('../../services/contextCollapse/operations.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    view = projectView(view)
  }
  return view
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: LocalJSXCommandContext,
  args: string,
): Promise<React.ReactNode> {
  // In fullscreen the detail sections are collapsed unless the argument is `all`
  const collapseDetailSections =
    isFullscreenEnvEnabled() && args.trim().toLowerCase() !== 'all'
  // An attached remote session reports the usage of its own conversation.
  const remote = getRemoteSessionHandle()
  if (remote) {
    try {
      const data = (await remote.sendControlRequest({
        subtype: 'get_context_usage',
      })) as ContextData
      const output = await renderToAnsiString(
        <ContextVisualization
          data={data}
          isRemote
          collapseDetailSections={collapseDetailSections}
        />,
      )
      onDone(output, {
        display: 'system',
        metaMessages: [
          formatContextAsMarkdownTable(data, { skipCollapseStatus: true }),
        ],
      })
    } catch (error) {
      onDone(`Couldn't fetch context from remote: ${errorMessage(error)}`)
    }
    return null
  }

  const {
    messages,
    getAppState,
    options: { mainLoopModel, tools },
  } = context

  const apiView = toApiView(messages)

  // Apply microcompact to get accurate representation of messages sent to API
  const { messages: compactedMessages } = await microcompactMessages(apiView)

  // Get terminal width for responsive sizing
  const terminalWidth = process.stdout.columns || 80

  const appState = getAppState()

  // Analyze context with compacted messages
  // Pass original messages as last parameter for accurate API usage extraction
  const data = await analyzeContextUsage(
    compactedMessages,
    mainLoopModel,
    async () => appState.toolPermissionContext,
    tools,
    appState.agentDefinitions,
    terminalWidth,
    context, // Pass full context for system prompt calculation
    undefined, // mainThreadAgentDefinition
    apiView, // Original messages for API usage extraction
    appState.autoCompactWindow,
  )

  // Render to ANSI string to preserve colors and pass to onDone like local commands do.
  // The meta message carries a Markdown summary of the same data.
  const output = await renderToAnsiString(
    <ContextVisualization
      data={data}
      collapseDetailSections={collapseDetailSections}
    />,
  )
  onDone(output, {
    display: 'system',
    metaMessages: [formatContextAsMarkdownTable(data)],
  })
  return null
}
