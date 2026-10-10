/** Why a CLI exited, read from the end of its screen. */
export interface ExitReason {
  code: 'background-session-conflict';
  /** The CLI's own explanation, on one line. */
  message: string;
}

/**
 * Claude refuses `--continue` when the most recent conversation in the directory is still running
 * in the background, prints this and exits with status 1.
 */
const BACKGROUND_CONFLICT = /Your most recent conversation is running in the background.*?(?:another session\.|$)/s;

/** Recognise a known early exit in a screen tail, or return null when the cause is not known. */
export function parseExitReason(tail: string): ExitReason | null {
  const text = tail.replace(/\s+/g, ' ');
  const hit = BACKGROUND_CONFLICT.exec(text);
  return hit ? { code: 'background-session-conflict', message: hit[0].trim() } : null;
}

const TAIL_LINES = 15;

/**
 * The end of a screen capture worth reading: no blank rows and no tmux "Pane is dead" banner, which
 * sits on the bottom row and would otherwise push a short error off the end of the tail.
 */
export function screenTail(screen: string, lines = TAIL_LINES): string {
  return screen
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l && !/^Pane is dead \(/.test(l))
    .slice(-lines)
    .join('\n');
}
