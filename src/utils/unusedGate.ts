import memoize from 'lodash-es/memoize.js'

// Always false; nothing calls it in this build.
export const unusedGate = memoize((): boolean => false)
