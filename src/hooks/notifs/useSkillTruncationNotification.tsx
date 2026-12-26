import { useEffect } from 'react'
import { getIsRemoteMode } from '../../bootstrap/state.js'
import { useNotifications } from '../../context/notifications.js'
import { useAppState } from '../../state/appStoreContext.js'
import { plural } from '../../utils/stringUtils.js'

const SKILL_BUDGET_NOTIFICATION_KEY = 'skill-budget-truncation'

/**
 * Warns when the skill listing doesn't fit its budget or has descriptions over
 * the per-entry cap; /doctor has the details.
 */
export function useSkillTruncationNotification(): void {
  const { addNotification, removeNotification } = useNotifications()
  const skillTruncationStats = useAppState(s => s.skillTruncationStats)
  useEffect(() => {
    // The body sits in a block of its own, behind an always-true condition
    if (!!(1 as number)) {
      if (getIsRemoteMode() || !skillTruncationStats) return
      const cappedCount = skillTruncationStats.cappedSkills.length
      const overBudget = skillTruncationStats.budgetMode !== 'fits'
      if (cappedCount === 0 && !overBudget) {
        removeNotification(SKILL_BUDGET_NOTIFICATION_KEY)
        return
      }
      const truncatedCount = skillTruncationStats.budgetTruncatedSkills.length
      const text = overBudget
        ? truncatedCount > 0
          ? `${truncatedCount} skill ${plural(truncatedCount, 'description')} ${skillTruncationStats.budgetMode === 'truncate' ? 'shortened' : 'dropped'} · /doctor for details`
          : 'Skill listing truncated · /doctor for details'
        : `${cappedCount} skill ${plural(cappedCount, 'description')} shortened · /doctor for details`
      addNotification({
        key: SKILL_BUDGET_NOTIFICATION_KEY,
        text,
        color: 'warning',
        priority: 'medium',
        timeoutMs: 10_000,
      })
    }
  }, [skillTruncationStats, addNotification, removeNotification])
}
