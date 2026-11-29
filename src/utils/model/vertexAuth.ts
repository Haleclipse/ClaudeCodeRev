import type { GoogleAuth } from 'google-auth-library'

export type VertexAuthConfig =
  | { kind: 'skip' }
  | { kind: 'default' }
  | { kind: 'keyFile'; path: string }

const VERTEX_AUTH_SCOPES = ['https://www.googleapis.com/auth/cloud-platform']

export async function buildVertexGoogleAuth(
  auth: VertexAuthConfig,
  projectId?: string,
): Promise<GoogleAuth> {
  if (auth.kind === 'skip')
    // Mock GoogleAuth for testing/proxy scenarios
    return {
      getClient: () => ({
        getRequestHeaders: () => ({}),
      }),
    } as unknown as GoogleAuth
  const { GoogleAuth } = await import('google-auth-library')
  return new GoogleAuth({
    scopes: VERTEX_AUTH_SCOPES,
    ...(auth.kind === 'keyFile' && { keyFilename: auth.path }),
    ...(projectId && { projectId }),
  })
}
