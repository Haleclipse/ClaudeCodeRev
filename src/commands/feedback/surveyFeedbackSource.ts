/**
 * Hands the survey follow-up that opened /feedback over to the command, which
 * sends it along with the report.
 */

/** Which survey follow-up opened /feedback */
export type SurveyFeedbackSource = {
  appearanceId: string
  response: string
  surveyType: string
  setAt: number
}

let pendingSource: SurveyFeedbackSource | null = null

export function setSurveyFeedbackSource(source: SurveyFeedbackSource): void {
  pendingSource = source
}

// The pending source, once; a follow-up older than 30 seconds is not attributed
// to the survey
export function takeSurveyFeedbackSource(): SurveyFeedbackSource | null {
  const source = pendingSource
  pendingSource = null
  if (!source || Date.now() - source.setAt > 30000) return null
  return source
}
