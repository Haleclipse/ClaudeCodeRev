/**
 * Tracks which tool uses were auto-approved by classifiers.
 * Populated from useCanUseTool.ts and permissions.ts, read from UserToolSuccessMessage.tsx.
 * State lives in AppState.classifierApprovals; writers take setAppState.
 */

import { feature } from 'bun:bundle'
import type { AppState } from '../state/AppStateStore.js'

export type ClassifierApproval = {
  classifier: 'bash' | 'auto-mode'
  matchedRule?: string
  reason?: string
}

export type ClassifierApprovalsState = {
  approvals: Map<string, ClassifierApproval>
  checking: Set<string>
}

type SetAppState = (f: (prev: AppState) => AppState) => void

export function setClassifierApproval(
  setAppState: SetAppState,
  toolUseID: string,
  matchedRule: string,
): void {
  if (!feature('BASH_CLASSIFIER')) {
    return
  }
  setAppState(prev => {
    const existing = prev.classifierApprovals.approvals.get(toolUseID)
    if (
      existing?.classifier === 'bash' &&
      existing.matchedRule === matchedRule
    ) {
      return prev
    }
    const approvals = new Map(prev.classifierApprovals.approvals)
    approvals.set(toolUseID, { classifier: 'bash', matchedRule })
    return {
      ...prev,
      classifierApprovals: { ...prev.classifierApprovals, approvals },
    }
  })
}

export function getClassifierApproval(
  appState: AppState,
  toolUseID: string,
): string | undefined {
  if (!feature('BASH_CLASSIFIER')) {
    return undefined
  }
  const approval = appState.classifierApprovals.approvals.get(toolUseID)
  if (!approval || approval.classifier !== 'bash') return undefined
  return approval.matchedRule
}

export function setYoloClassifierApproval(
  setAppState: SetAppState,
  toolUseID: string,
  reason: string,
): void {
  if (!feature('TRANSCRIPT_CLASSIFIER')) {
    return
  }
  setAppState(prev => {
    const existing = prev.classifierApprovals.approvals.get(toolUseID)
    if (existing?.classifier === 'auto-mode' && existing.reason === reason) {
      return prev
    }
    const approvals = new Map(prev.classifierApprovals.approvals)
    approvals.set(toolUseID, { classifier: 'auto-mode', reason })
    return {
      ...prev,
      classifierApprovals: { ...prev.classifierApprovals, approvals },
    }
  })
}

export function getYoloClassifierApproval(
  appState: AppState,
  toolUseID: string,
): string | undefined {
  if (!feature('TRANSCRIPT_CLASSIFIER')) {
    return undefined
  }
  const approval = appState.classifierApprovals.approvals.get(toolUseID)
  if (!approval || approval.classifier !== 'auto-mode') return undefined
  return approval.reason
}

export function setClassifierChecking(
  setAppState: SetAppState,
  toolUseID: string,
): void {
  if (!feature('BASH_CLASSIFIER') && !feature('TRANSCRIPT_CLASSIFIER')) return
  setAppState(prev => {
    if (prev.classifierApprovals.checking.has(toolUseID)) return prev
    const checking = new Set(prev.classifierApprovals.checking)
    checking.add(toolUseID)
    return {
      ...prev,
      classifierApprovals: { ...prev.classifierApprovals, checking },
    }
  })
}

export function clearClassifierChecking(
  setAppState: SetAppState,
  toolUseID: string,
): void {
  if (!feature('BASH_CLASSIFIER') && !feature('TRANSCRIPT_CLASSIFIER')) return
  setAppState(prev => {
    if (!prev.classifierApprovals.checking.has(toolUseID)) return prev
    const checking = new Set(prev.classifierApprovals.checking)
    checking.delete(toolUseID)
    return {
      ...prev,
      classifierApprovals: { ...prev.classifierApprovals, checking },
    }
  })
}

export function deleteClassifierApproval(
  setAppState: SetAppState,
  toolUseID: string,
): void {
  setAppState(prev => {
    if (!prev.classifierApprovals.approvals.has(toolUseID)) return prev
    const approvals = new Map(prev.classifierApprovals.approvals)
    approvals.delete(toolUseID)
    return {
      ...prev,
      classifierApprovals: { ...prev.classifierApprovals, approvals },
    }
  })
}

export function clearClassifierApprovals(setAppState?: SetAppState): void {
  if (!setAppState) return
  setAppState(prev => {
    const state = prev.classifierApprovals
    if (state.approvals.size === 0 && state.checking.size === 0) return prev
    return {
      ...prev,
      classifierApprovals: { approvals: new Map(), checking: new Set() },
    }
  })
}
