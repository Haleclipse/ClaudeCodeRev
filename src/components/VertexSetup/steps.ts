export type VertexAuthMethod = 'adc' | 'serviceAccount' | 'environment'

export type VertexWizardData = {
  authMethod?: VertexAuthMethod
  keyFile?: string
  projectId?: string
  region?: string
  verifiedIdentity?: string
  pinSonnet?: string
  pinOpus?: string
  pinHaiku?: string
}

export const VERTEX_STEP = {
  AUTH_METHOD: 0,
  SERVICE_ACCOUNT: 1,
  PROJECT: 2,
  REGION: 3,
  VERIFY: 4,
  PIN_MODELS: 5,
  CONFIRM: 6,
}
