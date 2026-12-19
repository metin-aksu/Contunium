// What Claude Code itself does with long Bash output: the baseline Contunium's
// savings are measured against, by the hook and by `execute` (code the agent
// would otherwise have run with the Bash tool).

/**
 * Claude Code stores Bash output over 30,000 characters in a file and shows
 * the agent a preview of about 2 KB instead (seen in Claude Code 2.1.302).
 * For such output this is what the agent would have read without Contunium,
 * so savings are measured against it and the reply stays within it.
 */
export const PERSISTED_PREVIEW_BYTES = 2300;
/** Bash output longer than this is stored in a file (characters; bytes for ASCII). */
export const PERSIST_THRESHOLD = 30_000;
/**
 * A failing Bash command's output reaches the agent cut in the middle to
 * about this many characters (Claude Code 2.1.302): the baseline for a
 * wrapped command that failed.
 */
export const FAILED_OUTPUT_BYTES = 10_000;
