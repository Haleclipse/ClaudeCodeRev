/**
 * Cloud gateway sign-in: the response of its device authorization request.
 */

// Side-effect imports; no visible usage.
import 'react/compiler-runtime'
import 'react'
import { z } from 'zod'
// Side-effect imports; no visible usage.
import '../bootstrap/state.js'
import '../ink.js'
import '../keybindings/useKeybinding.js'
import '../services/http/externalHttp.js'
import '../utils/browser.js'
import '../utils/debug.js'
import '../utils/errors.js'
import '../utils/gatewayRefresh.js'
import '../utils/gatewayTls.js'
import { lazySchema } from '../utils/lazySchema.js'
// Side-effect imports; no visible usage.
import './design-system/ConfirmSelect.js'
import './Spinner.js'
import './TextInput.js'

const deviceAuthorizationResponseSchema = lazySchema(() =>
  z.object({
    device_code: z.string(),
    user_code: z.string(),
    verification_uri: z.string(),
    verification_uri_complete: z.string().optional(),
    expires_in: z.number(),
    interval: z.number().optional(),
  }),
)
