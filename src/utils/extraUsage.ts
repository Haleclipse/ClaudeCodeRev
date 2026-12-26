import { isClaudeAISubscriber } from './auth.js'
import { has1mContext } from './context.js'
import { isOpus47FastModeEnabled } from './fastMode.js'
import {
  getDefaultMainLoopModel,
  parseUserSpecifiedModel,
} from './model/model.js'

export function isBilledAsExtraUsage(
  model: string | null,
  isFastMode: boolean,
  isOpus1mMerged: boolean,
): boolean {
  if (!isClaudeAISubscriber()) return false

  const m =
    model !== null
      ? parseUserSpecifiedModel(model).toLowerCase()
      : getDefaultMainLoopModel().toLowerCase()
  const isOpus46 = m.includes('opus-4-6')
  const isOpus47 = m.includes('opus-4-7')
  const isSonnet46 = m.includes('sonnet-4-6')

  if ((isOpus46 || (isOpus47FastModeEnabled() && isOpus47)) && isFastMode) {
    return true
  }
  if (!has1mContext(m)) return false

  if (isOpus46 && isOpus1mMerged) return false
  if (isOpus47 && isOpus1mMerged) return false

  return isOpus46 || isOpus47 || isSonnet46
}
