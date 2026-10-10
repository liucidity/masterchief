import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { hookLogPath } from './claude.js';
import type { Harness, HarnessPrepareOptions } from './harness.js';

/**
 * A stand-in CLI for tests: a shell loop that echoes each line it is given and
 * reports turn start and end through the same hook-log protocol as a real harness.
 */
export const fakeHarness: Harness = {
  id: 'fake',
  efforts: ['low', 'high'],
  semanticBusy: true,
  // A draft shows up as the last line of the screen, typed but not submitted.
  composerState: (screen) => (screen.trimEnd().split('\n').at(-1)?.startsWith('draft:') ? 'typing' : 'empty'),
  exitText: 'exit',
  interruptKeys: ['C-c'],
  validate(model, effort) {
    if (effort != null && !['low', 'high'].includes(effort)) return `invalid effort for fake: ${effort}`;
    if (model === 'bad-model') return 'invalid model: bad-model';
    return null;
  },
  async prepare(opts: HarnessPrepareOptions) {
    await mkdir(opts.stateDir, { recursive: true });
    const gen = randomUUID();
    const hookLog = hookLogPath(opts.stateDir, opts.agentId);
    const script = [
      `ev() { printf '%s %s %s\\n' '${gen}' "$(date +%s)" "$1" >> '${hookLog}'; }`,
      `turn() { ev prompt; case "$1" in slow*) sleep 1.5;; ask*) ev waiting; sleep 3; ev working; sleep 1;; hang*) sleep 60;; "do: "*) sh -c "${'$'}{1#do: }";; esac; echo "got: $1"; ev stop; }`,
      `echo ready`,
      `if [ -n "$MC_FIRST" ]; then turn "$MC_FIRST"; fi`,
      `while IFS= read -r line; do turn "$line"; done`,
    ].join('\n');
    return {
      command: ['sh', '-c', script],
      env: { MC_FIRST: opts.initialPrompt ?? '', MC_AGENT_ID: opts.agentId },
      gen,
      hookLog,
    };
  },
};

/** What Claude prints before exiting with status 1 when --continue meets a conversation still running in the background. */
export const BACKGROUND_REFUSAL =
  'Your most recent conversation is running in the background (session 1f2e3d4c). Use claude agents to find and attach to it, or claude --resume to pick another session.';

/**
 * A stand-in for a CLI that refuses to start: it prints the message and exits 1. With `when: 'resume'`
 * it refuses only a resumed launch and behaves like the fake harness otherwise.
 */
export function refusingHarness(message: string, when: 'always' | 'resume' = 'always'): Harness {
  return {
    ...fakeHarness,
    id: 'refusing',
    async prepare(opts) {
      if (when === 'resume' && !opts.resume) return fakeHarness.prepare(opts);
      const launch = await fakeHarness.prepare(opts);
      return { ...launch, command: ['sh', '-c', 'printf "%s\\n" "$MC_MESSAGE"; exit 1'], env: { ...launch.env, MC_MESSAGE: message } };
    },
  };
}
