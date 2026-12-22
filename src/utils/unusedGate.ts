import { memoize } from 'lodash-es'

// Always false; nothing calls it in this build.
export const unusedGate = memoize((): boolean => false)
