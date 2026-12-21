#!/usr/bin/env node
'use strict';

const os = require('node:os');
const path = require('node:path');
const { createAutoProber } = require('../clean/auto-probe');

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    console.log('Usage: probe-models.js [--status | --check | --force]');
    console.log('  --status  Print current CLI version and daily auto-probe state');
    console.log('  --check   Check Qoder CLI version & model list now; probe only if changed (default)');
    console.log('  --force   Force a full capability re-probe of all models right now');
    return;
  }

  const stateDir = process.env.QODER_STATE_DIR || path.join(os.homedir(), '.local/state/qorder-local');
  const cliCommand = process.env.CLI_COMMAND || path.join(os.homedir(), '.local/bin/qodercli');
  const prober = createAutoProber({ stateDir, cliCommand });

  if (args.has('--status')) {
    console.log(JSON.stringify(prober.getStatus(), null, 2));
    return;
  }

  const force = args.has('--force');
  const outcome = await prober.check({ force, ignoreSchedule: true, background: false });
  console.log(JSON.stringify(outcome, null, 2));
  if (outcome.error || outcome.result?.error) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error(err?.message || err);
    process.exitCode = 1;
  });
}
