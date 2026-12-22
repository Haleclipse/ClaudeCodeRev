// Constants without any reader in this build. `let` keeps the bundler from
// folding the product away.
let unusedFactorA = 25
let unusedFactorB = 80
export const UNUSED_PRODUCT = unusedFactorA * unusedFactorB
