#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// Alias for `mc tui`, kept so existing muscle memory and scripts keep working.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runTui } from './app.js';

await runTui(process.argv.slice(2), process.env.MC_HOME ?? join(homedir(), '.masterchief'));
