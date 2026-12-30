/**
 * Health ratings of skills, shown as a dot in the `/plugin` installed list.
 */

import memoize from 'lodash-es/memoize.js'
import { useEffect, useState } from 'react'
import { logForDebugging } from '../../utils/debug.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { firstPartyApi } from '../http/firstParty.js'

export type SkillHealth = 'good' | 'warn' | 'poor'

const SKILL_HEALTH_VALUES = new Set<string>(['good', 'warn', 'poor'])

type SkillsResponse = {
  skills?: Array<{ skill_name?: string; health?: unknown }>
}

function isSkillHealth(value: unknown): value is SkillHealth {
  return typeof value === 'string' && SKILL_HEALTH_VALUES.has(value)
}

/**
 * Health by skill name, or null when the dashboard is off or the request
 * fails. Fetched once per process.
 */
const fetchSkillHealth = memoize(
  async (): Promise<Map<string, SkillHealth> | null> => {
    if (
      !getFeatureValue_CACHED_MAY_BE_STALE(
        'tengu_skills_dashboard_enabled',
        false,
      )
    ) {
      return null
    }
    try {
      const res = await firstPartyApi.get<SkillsResponse>(
        '/api/claude_code/skills',
        { auth: 'async', timeout: 5000, validateStatus: () => true },
      )
      if (!res.ok) {
        logForDebugging(`Skill health fetch skipped: ${res.reason}`)
        return null
      }
      if (res.status >= 400) {
        logForDebugging(`Skill health fetch skipped: status ${res.status}`)
        return null
      }
      const skills = res.data?.skills
      if (!Array.isArray(skills)) return null
      const healthByName = new Map<string, SkillHealth>()
      for (const skill of skills) {
        if (skill.skill_name && isSkillHealth(skill.health)) {
          healthByName.set(skill.skill_name, skill.health)
        }
      }
      return healthByName
    } catch (error) {
      logForDebugging(`Skill health fetch skipped: ${error}`)
      return null
    }
  },
)

export function useSkillHealth(): Map<string, SkillHealth> | null {
  const [health, setHealth] = useState<Map<string, SkillHealth> | null>(null)
  useEffect(() => {
    let cancelled = false
    void fetchSkillHealth().then(result => {
      if (!cancelled && result) setHealth(result)
    })
    return () => {
      cancelled = true
    }
  }, [])
  return health
}
