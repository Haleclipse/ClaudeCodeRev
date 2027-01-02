/**
 * The layers on ToolUseContext.permissionLayers, and the reads of the
 * permission context and the effort value with the layers applied.
 */

import type { AppState } from '../state/AppStateStore.js'
import type { ToolPermissionContext, ToolUseContext } from '../Tool.js'
import { addAllowedToolsToPermissionContext } from './forkedAgent.js'

/**
 * One change on top of the app state, made by a skill or command
 * (allowed_tools, effort, model) or for a subagent (avoid_prompts, effort).
 */
export type PermissionLayer =
  | { kind: 'allowed_tools'; allowedTools: readonly string[] }
  | { kind: 'avoid_prompts' }
  | { kind: 'effort'; effort: AppState['effortValue'] }
  | { kind: 'model'; mainLoopModel: string }

/** The app state's toolPermissionContext with the layers applied in order */
export function getPermissionContext(
  context: ToolUseContext,
): ToolPermissionContext {
  let permissionContext = context.getAppState().toolPermissionContext
  const layers = context.permissionLayers
  if (!layers) return permissionContext
  for (const layer of layers) {
    switch (layer.kind) {
      case 'allowed_tools':
        permissionContext = addAllowedToolsToPermissionContext(
          permissionContext,
          [...layer.allowedTools],
        )
        break
      case 'avoid_prompts':
        if (!permissionContext.shouldAvoidPermissionPrompts) {
          permissionContext = {
            ...permissionContext,
            shouldAvoidPermissionPrompts: true,
          }
        }
        break
      case 'effort':
      case 'model':
        break
    }
  }
  return permissionContext
}

/** The app state's effortValue, overridden by each effort layer in order */
export function getEffortValue(context: ToolUseContext): AppState['effortValue'] {
  let effortValue = context.getAppState().effortValue
  const layers = context.permissionLayers
  if (!layers) return effortValue
  for (const layer of layers) {
    if (layer.kind === 'effort') effortValue = layer.effort
  }
  return effortValue
}

/**
 * The context with `layers` appended to its layers; the last model layer among
 * them also sets options.mainLoopModel. Without layers the context is returned
 * as it is.
 */
export function addPermissionLayers(
  context: ToolUseContext,
  layers: readonly PermissionLayer[],
): ToolUseContext {
  if (layers.length === 0) return context
  const permissionLayers = context.permissionLayers
    ? [...context.permissionLayers, ...layers]
    : [...layers]
  let mainLoopModel: string | undefined
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i]!
    if (layer.kind === 'model') {
      mainLoopModel = layer.mainLoopModel
      break
    }
  }
  return {
    ...context,
    permissionLayers,
    ...(mainLoopModel !== undefined && {
      options: { ...context.options, mainLoopModel },
    }),
  }
}
