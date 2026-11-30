// Only the session state factory and its singleton are visible in the
// external build (2.1.108). No use of the singleton is visible there.
function createSessionState() {
  return {
    fileContentCache: new Map(),
    turnBaselines: new Map(),
    dirtyAttributions: new Map(),
    gitStatusInFlight: new Map(),
    hooksRegistered: false,
  }
}

const sessionState = createSessionState()

export {}
