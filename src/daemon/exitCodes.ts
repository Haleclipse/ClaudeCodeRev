/** Exit status of a daemon worker that the supervisor should not respawn. */
export const EXIT_CODE_PERMANENT = 78

/** Exit status of a daemon worker that failed for the moment. */
export const EXIT_CODE_TRANSIENT = 75

/** Exit status after an uncaught error under CLAUDE_CODE_SUPERVISED. */
export const EXIT_CODE_SUPERVISED_ERROR = 70
