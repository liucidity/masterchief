import { expect, test } from 'vitest';
import { parseExitReason, screenTail } from './exit-reason.js';
import { BACKGROUND_REFUSAL } from './fake-harness.js';

test('recognises the background-session refusal, however its lines were broken', () => {
  const wrapped = BACKGROUND_REFUSAL.replace(/(.{1,40})(\s|$)/g, '$1\n');
  expect(parseExitReason(`$ claude --continue\n${wrapped}\n`)).toEqual({ code: 'background-session-conflict', message: BACKGROUND_REFUSAL.replace(/\s+/g, ' ') });
  expect(parseExitReason(BACKGROUND_REFUSAL)).toMatchObject({ code: 'background-session-conflict' });
});

test('anything else is not a known reason', () => {
  expect(parseExitReason('')).toBeNull();
  expect(parseExitReason('boom: no such model')).toBeNull();
});

test('the screen tail drops blank rows and the tmux dead-pane banner', () => {
  const screen = ['boom', '', '', 'x', ...Array(20).fill(''), 'Pane is dead (status 1, Sat Oct 10 00:11:02 2026)'].join('\n');
  expect(screenTail(screen)).toBe('boom\nx');
  expect(screenTail('a\nb\nc', 2)).toBe('b\nc');
});
