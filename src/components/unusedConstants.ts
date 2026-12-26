// Side-effect imports; no visible usage. The two React imports each leave
// their own binding.
import 'react/compiler-runtime'
import 'react'
import 'react'
import '../ink/jediTermInput.js'
import '../ink/scrollProbe.js'
import '../ink/scrollWheelConfig.js'
import '../ink.js'

// Constants without any reader. `let` keeps the bundler from folding the
// product away.
let unusedFactorA = 25
let unusedFactorB = 80
export const UNUSED_PRODUCT = unusedFactorA * unusedFactorB
