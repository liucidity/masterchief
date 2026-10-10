import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, Store } from '@masterchief/core';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { COMMANDS, runCli, type CliIO } from './cli.js';
import { commanderInstructions } from './commander-instructions.js';
import { BACKGROUND_REFUSAL, fakeHarness, refusingHarness } from './fake-harness.js';
import type { Harness, HarnessPrepareOptions } from './harness.js';
import { Mc } from './mc.js';
import { TmuxBackend } from './tmux.js';
import { freshWorktrees } from './worktree-provider.js';

let home: string;
let store: Store;
let tmux: TmuxBackend;
let mc: Mc;
let stub: string;
let seen: HarnessPrepareOptions[];

const waitFor = async (fn: () => Promise<boolean> | boolean, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out');
};

// Stands in for the compiled mc entrypoint: `watch` takes the lock like the real one, anything else echoes.
const STUB = `
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'watch') {
  const file = join(process.env.MC_HOME, 'watch.pid');
  writeFileSync(file, String(process.pid));
  process.on('SIGTERM', () => { rmSync(file, { force: true }); process.exit(0); });
  setInterval(() => {}, 1000);
} else {
  console.log('stub:' + args.join(' '));
}
`;

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'mc-cmdhome-')));
  stub = join(home, 'stub-cli.mjs');
  await writeFile(stub, STUB);
  store = new Store(openDb());
  tmux = new TmuxBackend({ socket: `mc-cmdtest-${process.pid}-${Date.now()}` });
  seen = [];
  const spy: Harness = {
    ...fakeHarness,
    prepare: async (opts) => {
      seen.push(opts);
      return fakeHarness.prepare(opts);
    },
  };
  mc = new Mc({ store, tmux, worktrees: freshWorktrees, home, cliPath: stub, extraEnv: { MC_TMUX_SOCKET: 'x' }, harnessFor: (id) => (id === 'fake' ? spy : fakeHarness) });
});
afterEach(async () => {
  await mc.stopWatcher().catch(() => undefined);
  await tmux.killServer();
  await rm(home, { recursive: true, force: true });
});

test('commander start writes its instructions and shim, launches a window and sends the startup prompt', async () => {
  const r = await mc.commanderStart({ harness: 'fake' });
  expect(r).toMatchObject({ agentId: 'commander', already: false, resumed: false });
  expect(readFileSync(join(home, 'commander', 'CLAUDE.md'), 'utf8')).toContain('# MasterChief Commander');
  expect(execFileSync(join(home, 'bin', 'mc'), ['hello', 'there'], { encoding: 'utf8' })).toBe('stub:hello there\n');

  const opts = seen[0]!;
  expect(opts).toMatchObject({ role: 'commander', cwd: join(home, 'commander'), permissionMode: 'default', resume: false });
  expect(opts.denyTools).toEqual(['Edit', 'Write', 'NotebookEdit']);
  expect(opts.allowTools).toContain('Bash(mc *)');

  await waitFor(async () => (await tmux.capture(r.endpoint, 50)).includes('got: Session start'));
  expect(store.getAgent('commander')).toMatchObject({ role: 'commander', permanent: true, harness: 'fake' });
});

test('commander start is idempotent while alive, resumes after its window dies, and --fresh does not resume', async () => {
  const first = await mc.commanderStart({ harness: 'fake' });
  expect(await mc.commanderStart({ harness: 'fake' })).toMatchObject({ already: true, endpoint: first.endpoint });
  expect(seen).toHaveLength(1);

  await tmux.destroy(first.endpoint);
  const second = await mc.commanderStart({ harness: 'fake' });
  expect(second).toMatchObject({ already: false, resumed: true });
  expect(seen[1]!.resume).toBe(true);
  expect(store.listAgents().filter((a) => a.role === 'commander')).toHaveLength(1);

  await tmux.destroy(second.endpoint!);
  expect(await mc.commanderStart({ harness: 'fake', fresh: true })).toMatchObject({ resumed: false });
});

// A second service over the same home, store and tmux, whose harness is the given one.
const mcWith = (harness: Harness, extra: Partial<ConstructorParameters<typeof Mc>[0]> = {}) =>
  new Mc({ store, tmux, worktrees: freshWorktrees, home, cliPath: stub, extraEnv: { MC_TMUX_SOCKET: 'x' }, harnessFor: () => harness, ...extra });
const windows = async () => (await tmux.list()).filter((w) => w.status === 'alive');

test('a refused --continue falls back to a fresh start and says so', async () => {
  const first = await mc.commanderStart({ harness: 'fake' });
  await tmux.destroy(first.endpoint);

  const seenResume: boolean[] = [];
  const base = refusingHarness(BACKGROUND_REFUSAL, 'resume');
  const refuses: Harness = { ...base, prepare: (opts) => (seenResume.push(!!opts.resume), base.prepare(opts)) };
  const r = await mcWith(refuses).commanderStart({ harness: 'fake' });

  expect(r).toMatchObject({ already: false, resumed: false, fellBackFrom: 'background-session-conflict' });
  expect(r).toHaveProperty('reason', expect.stringMatching(/^Your most recent conversation is running in the background \(session 1f2e3d4c\).*pick another session\.$/));
  expect(seenResume).toEqual([true, false]);
  expect(await tmux.status(first.endpoint)).toBe('missing');
  expect(await tmux.status(r.endpoint)).toBe('alive');
  expect(await windows()).toHaveLength(1);
  expect(store.listAgents().filter((a) => a.role === 'commander')).toEqual([expect.objectContaining({ endpoint: r.endpoint })]);
  const started = store.listEvents().filter((e) => e.kind === 'commander-started');
  expect(started.at(-1)!.payload).toMatchObject({ resumed: false, fellBackFrom: 'background-session-conflict' });
  expect(store.listEvents().some((e) => e.kind === 'commander-start-failed')).toBe(false);
  await waitFor(async () => (await tmux.capture(r.endpoint, 50)).includes('got: Session start'));
});

test('an early exit for any other reason is an error carrying the screen, and leaves nothing behind', async () => {
  const dies = refusingHarness('boom: no such model');
  await expect(mcWith(dies).commanderStart({ harness: 'fake' })).rejects.toThrow(/exited right after launch:\nboom: no such model/);
  expect(store.listAgents()).toEqual([]);
  expect(await tmux.list()).toEqual([]);
  expect(store.listEvents().find((e) => e.kind === 'commander-start-failed')!.payload).toMatchObject({ resumed: false, tail: 'boom: no such model' });

  // A resumed launch that dies for another reason is not retried, and keeps the one commander row.
  const first = await mc.commanderStart({ harness: 'fake' });
  await tmux.destroy(first.endpoint);
  const seenResume: boolean[] = [];
  const base = refusingHarness('boom: no such model');
  const spy: Harness = { ...base, prepare: (opts) => (seenResume.push(!!opts.resume), base.prepare(opts)) };
  await expect(mcWith(spy).commanderStart({ harness: 'fake' })).rejects.toThrow(/boom: no such model/);
  expect(seenResume).toEqual([true]);
  expect(await windows()).toEqual([]);
  expect(store.listAgents().filter((a) => a.role === 'commander')).toHaveLength(1);
});

test('a refusal on the fresh retry is an error too, not another retry', async () => {
  const first = await mc.commanderStart({ harness: 'fake' });
  await tmux.destroy(first.endpoint);
  await expect(mcWith(refusingHarness(BACKGROUND_REFUSAL)).commanderStart({ harness: 'fake' })).rejects.toThrow(/running in the background/);
  expect(await tmux.list()).toEqual([]);
});

test('a healthy start does not wait out the startup window, which tests can shorten', async () => {
  const t = Date.now();
  await mcWith(fakeHarness, { startupConfirmMs: 60_000 }).commanderStart({ harness: 'fake' });
  expect(Date.now() - t).toBeLessThan(4000);
  await tmux.killServer();
  // A harness with no hook events is confirmed by staying alive for the window.
  const silent: Harness = { ...fakeHarness, prepare: async (opts) => ({ ...(await fakeHarness.prepare(opts)), hookLog: null, command: ['sh', '-c', 'cat'] }) };
  const t2 = Date.now();
  await mcWith(silent, { startupConfirmMs: 300 }).commanderStart({ harness: 'fake', fresh: true });
  expect(Date.now() - t2).toBeGreaterThanOrEqual(300);
});

test('commander stop retires it, and attach needs a running commander', async () => {
  expect(() => mc.attachCommand()).toThrow(/no commander is running/);
  const r = await mc.commanderStart({ harness: 'fake' });
  expect(mc.attachCommand()).toEqual(['tmux', '-L', expect.stringContaining('mc-cmdtest'), 'select-window', '-t', r.endpoint, ';', 'attach-session', '-t', 'mc']);
  expect((await mc.commanderStatus()).verdict).not.toBeNull();
  await mc.commanderStop();
  expect(await tmux.status(r.endpoint)).toBe('missing');
  expect((await mc.commanderStatus()).agent).toBeNull();
  await expect(mc.commanderStop()).rejects.toThrow(/no commander/);
});

test('starting the commander also starts the background watcher once, and it can be stopped', async () => {
  expect(await mc.watchStatus()).toEqual({ running: false });
  await mc.commanderStart({ harness: 'fake' });
  const s = await mc.watchStatus();
  expect(s.running).toBe(true);
  expect(await mc.ensureWatcherBackground()).toMatchObject({ running: true, started: false, pid: s.pid });
  expect(await mc.stopWatcher()).toEqual({ stopped: true });
  expect(await mc.watchStatus()).toEqual({ running: false });
  expect(await mc.stopWatcher()).toEqual({ stopped: false });
  expect(existsSync(join(home, 'watch.log'))).toBe(true);
});

test('the instructions mention only commands that exist', () => {
  const text = commanderInstructions({ home: '/h' });
  const mentioned = new Set([...text.matchAll(/`mc ([a-z]+)/g)].map((m) => m[1]!));
  expect(mentioned.size).toBeGreaterThan(8);
  for (const cmd of mentioned) expect(COMMANDS, `mc ${cmd}`).toContain(cmd);
  expect(text).toContain('/h/config/dispatch.md');
});

const cli = async (argv: string[], io: Partial<CliIO> = {}, service = mc) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, service, { out: (t) => out.push(t), err: (t) => err.push(t), ...io });
  return { code, out: out.join('\n'), err: err.join('\n') };
};

test('up starts the watcher and the Commander, and repeating it changes nothing', async () => {
  const first = await mc.up({ harness: 'fake' });
  expect(first).toMatchObject({ home, watcher: { running: true, started: true }, commander: { agentId: 'commander', already: false } });
  const again = await mc.up({ harness: 'fake' });
  expect(again).toMatchObject({ watcher: { running: true, started: false, pid: first.watcher.pid }, commander: { already: true, endpoint: first.commander.endpoint } });
  expect(await windows()).toHaveLength(1);
  expect(store.listAgents().filter((a) => a.role === 'commander')).toHaveLength(1);
});

test('up creates a missing home, and rewrites the shim to the node that is running', async () => {
  const fresh = join(home, 'nested', 'home');
  const otherTmux = new TmuxBackend({ socket: `mc-cmdtest-up-${process.pid}-${Date.now()}` });
  const other = mcWith(fakeHarness, { home: fresh, store: new Store(openDb()), tmux: otherTmux });
  try {
    await other.up({ harness: 'fake' });
    expect(readFileSync(join(fresh, 'bin', 'mc'), 'utf8')).toContain(`'${process.execPath}'`);
    await writeFile(join(fresh, 'bin', 'mc'), "#!/bin/sh\nexec '/gone/node' '/gone/cli.js' \"$@\"\n");
    await other.up({ harness: 'fake' });
    expect(readFileSync(join(fresh, 'bin', 'mc'), 'utf8')).toContain(`'${process.execPath}'`);
  } finally {
    await other.stopWatcher().catch(() => undefined);
    await otherTmux.killServer();
  }
});

test('mc up opens the TUI in a terminal and prints status JSON otherwise', async () => {
  const opened: string[][] = [];
  const tui = async (args: string[]) => void opened.push(args);

  const piped = await cli(['up', '--harness', 'fake'], { isTTY: false, tui });
  expect(JSON.parse(piped.out)).toMatchObject({ home, watcher: { running: true }, commander: { already: false } });
  expect(opened).toEqual([]);

  // Everything is running now, so a terminal goes straight to the TUI.
  const tty = await cli(['up', '--harness', 'fake'], { isTTY: true, tui });
  expect(tty).toEqual({ code: 0, out: '', err: '' });
  expect(opened).toEqual([[]]);

  const noTui = await cli(['up', '--harness', 'fake', '--no-tui'], { isTTY: true, tui });
  expect(JSON.parse(noTui.out)).toMatchObject({ commander: { already: true } });
  expect(opened).toHaveLength(1);

  expect((await cli(['tui', '--once'], { tui })).code).toBe(0);
  expect(opened.at(-1)).toEqual(['--once']);
  expect((await cli(['tui'])).err).toContain('the TUI is not available here');
});

test('mc up says when the Commander had to start fresh, and fails loudly when it cannot start', async () => {
  const first = await mc.commanderStart({ harness: 'fake' });
  await tmux.destroy(first.endpoint);
  const opened: string[][] = [];
  const r = await cli(['up'], { isTTY: true, tui: async (a) => void opened.push(a) }, mcWith(refusingHarness(BACKGROUND_REFUSAL, 'resume')));
  expect(r.code).toBe(0);
  expect(r.err).toContain('started a fresh one');
  expect(r.err).toContain('running in the background');
  expect(opened).toEqual([[]]);

  await mc.commanderStop();
  const dead = await cli(['up', '--fresh'], { isTTY: true, tui: async (a) => void opened.push(a) }, mcWith(refusingHarness('boom: cannot start')));
  expect(dead.code).toBe(1);
  expect(dead.err).toContain('boom: cannot start');
  expect(opened).toHaveLength(1);
});

test('doctor reports a healthy install, then each thing that breaks with how to fix it', async () => {
  await mc.up({ harness: 'fake' });
  const healthy = await mc.doctor();
  expect(healthy.ok).toBe(true);
  expect(healthy.checks.map((c) => c.name)).toEqual(['home', 'shim', 'tmux', 'watcher', 'commander']);
  expect(healthy.checks.every((c) => !('fix' in c))).toBe(true);

  await writeFile(join(home, 'bin', 'mc'), "#!/bin/sh\nexec '/gone/node' --disable-warning=ExperimentalWarning '" + stub + "' \"$@\"\n");
  await mc.stopWatcher();
  await tmux.destroy((await mc.commanderStatus()).agent!.endpoint!);
  const broken = await mc.doctor();
  const failed = Object.fromEntries(broken.checks.filter((c) => !c.ok).map((c) => [c.name, c]));
  expect(broken.ok).toBe(false);
  expect(Object.keys(failed)).toEqual(['shim', 'watcher', 'commander']);
  expect(failed.shim).toMatchObject({ detail: expect.stringContaining('/gone/node'), fix: expect.stringContaining('mc up') });
  expect(failed.watcher!.fix).toContain('mc watch --background');
  expect(failed.commander!.fix).toContain('mc commander start');

  const noTmux = await mcWith(fakeHarness, { tmuxCommand: '/nonexistent/tmux' }).doctor();
  expect(noTmux.checks.find((c) => c.name === 'tmux')).toMatchObject({ ok: false, fix: expect.stringContaining('install tmux') });

  const r = await cli(['doctor']);
  expect(r.code).toBe(1);
  expect(JSON.parse(r.out).ok).toBe(false);
});

test('doctor on an empty home flags only what is not started yet', async () => {
  const r = await mc.doctor();
  expect(r.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(['watcher', 'commander']);
  expect(r.checks.find((c) => c.name === 'shim')).toMatchObject({ ok: true, detail: expect.stringContaining('not written yet') });
});
