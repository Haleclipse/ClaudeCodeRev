import { getDefaultVertexBaseUrl } from '../../utils/envUtils.js'
import { ALL_MODEL_CONFIGS } from '../../utils/model/configs.js'
import {
  DEFAULT_3P_HAIKU_KEY,
  DEFAULT_3P_OPUS_KEY,
  DEFAULT_3P_SONNET_KEY,
} from '../../utils/model/model.js'
import {
  buildVertexGoogleAuth,
  type VertexAuthConfig,
} from '../../utils/model/vertexAuth.js'
import type { VertexWizardData } from './steps.js'

export type ModelTestFailure =
  | 'auth'
  | 'permission'
  | 'model'
  | 'network'
  | 'other'

export type ModelTestResult = { ok: boolean; reason?: ModelTestFailure }

export type VerifyResult =
  | { status: 'ok'; identity: string; note?: string }
  | { status: 'error'; error: string; command?: string }

const CREDENTIALS_TIMEOUT_MS = 12000

const ADC_LOGIN_COMMAND = 'gcloud auth application-default login'

export function getDefaultVertexModels(): {
  sonnet: string
  opus: string
  haiku: string
} {
  return {
    sonnet: ALL_MODEL_CONFIGS[DEFAULT_3P_SONNET_KEY].vertex,
    opus: ALL_MODEL_CONFIGS[DEFAULT_3P_OPUS_KEY].vertex,
    haiku: ALL_MODEL_CONFIGS[DEFAULT_3P_HAIKU_KEY].vertex,
  }
}

export function getVertexModelCandidates(tier: string): string[] {
  const ids = new Set<string>()
  for (const config of Object.values(ALL_MODEL_CONFIGS))
    if (config.vertex.toLowerCase().includes(tier)) ids.add(config.vertex)
  return [...ids].sort().reverse()
}

function toVertexAuth(data: VertexWizardData): VertexAuthConfig {
  if (data.authMethod === 'serviceAccount' && data.keyFile)
    return { kind: 'keyFile', path: data.keyFile }
  return { kind: 'default' }
}

export async function verifyVertexCredentials(
  data: VertexWizardData,
): Promise<VerifyResult> {
  let identity: string
  try {
    const auth = await buildVertexGoogleAuth(
      toVertexAuth(data),
      data.projectId,
    )
    const tokenRequest = (async () => {
      await (await auth.getClient()).getAccessToken()
    })()
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(
        reject => reject(new Error('Timed out waiting for GCP credentials')),
        CREDENTIALS_TIMEOUT_MS,
        reject,
      ),
    )
    await Promise.race([tokenRequest, timeout])
    let email: string | undefined
    try {
      email = (await auth.getCredentials()).client_email
    } catch {
      email = undefined
    }
    identity =
      email ??
      (data.authMethod === 'serviceAccount'
        ? `service account (${data.keyFile})`
        : 'Application Default Credentials')
  } catch (error) {
    return { status: 'error', ...describeGcpError(error, data) }
  }
  const model = getDefaultVertexModels().haiku
  const result = await testModel(data, model)
  if (result.ok)
    return {
      status: 'ok',
      identity,
      note: `Test request to ${model} succeeded.`,
    }
  switch (result.reason) {
    case 'auth':
      return {
        status: 'error',
        error:
          'Got a token, but Vertex AI rejected it. The credential may lack the cloud-platform scope.',
      }
    case 'permission':
      return {
        status: 'error',
        error: `Permission denied calling Vertex AI in project "${data.projectId}". The principal needs the aiplatform.endpoints.predict permission (Vertex AI User role), and the Vertex AI API must be enabled.`,
      }
    case 'model':
      return {
        status: 'ok',
        identity,
        note: `Credentials work, but ${model} returned not-found in ${data.region}. Pin a model you have access to on the next step, or try the 'global' region.`,
      }
    case 'network':
      return {
        status: 'error',
        error: `Could not reach Vertex AI in region "${data.region}". Check the region name and your network.`,
      }
    case 'other':
      return {
        status: 'ok',
        identity,
        note: `Credentials work, but the test request to ${model} failed. You can pin a different model on the next step.`,
      }
  }
}

export async function testModel(
  data: VertexWizardData,
  model: string,
): Promise<ModelTestResult> {
  let client
  try {
    client = await createClient(data)
  } catch {
    return { ok: false, reason: 'auth' }
  }
  try {
    await client.messages.create({
      model: model.replace(/\[1m\]$/i, ''),
      max_tokens: 1,
      messages: [{ role: 'user', content: '.' }],
    })
    return { ok: true }
  } catch (error) {
    const status = (error as { status?: number } | undefined)?.status
    if (status === 401) return { ok: false, reason: 'auth' }
    if (status === 403) return { ok: false, reason: 'permission' }
    if (status === 400 || status === 404) return { ok: false, reason: 'model' }
    if (status === 429) return { ok: true }
    if (status === undefined) return { ok: false, reason: 'network' }
    return { ok: false, reason: 'other' }
  }
}

async function createClient(data: VertexWizardData) {
  const [{ AnthropicVertex }, { getProxyFetchOptions }] = await Promise.all([
    import('@anthropic-ai/vertex-sdk'),
    import('../../utils/proxy.js'),
  ])
  const googleAuth = await buildVertexGoogleAuth(
    toVertexAuth(data),
    data.projectId,
  )
  return new AnthropicVertex({
    region: data.region,
    projectId: data.projectId,
    googleAuth,
    maxRetries: 0,
    timeout: 15000,
    fetchOptions: getProxyFetchOptions({
      url:
        process.env.ANTHROPIC_VERTEX_BASE_URL ||
        getDefaultVertexBaseUrl(data.region),
    }),
  })
}

function describeGcpError(
  error: unknown,
  data: VertexWizardData,
): { error: string; command?: string } {
  const message =
    (error as { message?: string } | undefined)?.message ?? String(error)
  if (
    data.authMethod === 'serviceAccount' &&
    /ENOENT|no such file/i.test(message)
  )
    return { error: `Service account key file not found: ${data.keyFile}` }
  if (/Could not load the default credentials/i.test(message))
    return data.authMethod === 'adc'
      ? {
          error: 'No Application Default Credentials found. Run:',
          command: ADC_LOGIN_COMMAND,
        }
      : {
          error:
            'No GCP credentials found in the environment. Set GOOGLE_APPLICATION_CREDENTIALS or run gcloud auth application-default login.',
        }
  if (/invalid_grant|Token has been expired|reauth/i.test(message)) {
    if (data.authMethod === 'serviceAccount')
      return {
        error:
          'Service account credentials have been revoked or expired. Obtain a new key file from GCP IAM (IAM → Service Accounts → Keys → Add Key).',
      }
    if (data.authMethod === 'adc')
      return { error: 'GCP credentials expired. Run:', command: ADC_LOGIN_COMMAND }
    return {
      error:
        'GCP credentials in the environment have expired or been revoked. Refresh them (gcloud auth application-default login for ADC, or replace the GOOGLE_APPLICATION_CREDENTIALS key file).',
    }
  }
  if (/Unable to detect a Project Id/i.test(message))
    return {
      error:
        'Could not determine a GCP project from the credentials. Go back and set the project ID explicitly.',
    }
  if (/Timed out waiting for GCP/i.test(message))
    return {
      error:
        'Timed out resolving GCP credentials (no ADC, no key file, and no GCE metadata server).',
      ...(data.authMethod === 'adc' && { command: ADC_LOGIN_COMMAND }),
    }
  return { error: message }
}
