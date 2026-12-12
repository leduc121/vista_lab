#!/usr/bin/env node
'use strict';
/**
 * Gives this Station's approved-program executor its own Edge device identity (see ../physical-identity.js). Run it on the Station, with the
 * Desktop closed:
 *
 *   node scripts/provision-physical-identity.cjs --check
 *   VISTA_ENROLLMENT_CODE=<one-time code from Web: Devices, bound to this robot> node scripts/provision-physical-identity.cjs
 *
 * Options: --config-dir <dir> (default ~/.config/vista-lab-station), --api <https://…/api/v1> (default educationApi from environment.json),
 *          --agent-dir <dir> and --python <file> (also repoint the Edge client used for approved programs), --check (validate only).
 * The code is read from VISTA_ENROLLMENT_CODE or typed at the prompt; it is never printed. Nothing is suspended or deleted.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { StationApi } = require('../station-api');
const { adoptPhysicalIdentity } = require('../physical-identity');

function argument(name) { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; }

async function ask(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => rl.question(prompt, (answer) => { rl.close(); resolve(answer.trim()); }));
}

(async () => {
  const configDir = path.resolve(argument('--config-dir') || path.join(os.homedir(), '.config', 'vista-lab-station'));
  const dryRun = process.argv.includes('--check');
  let educationApi = argument('--api') || process.env.VISTA_EDUCATION_API || '';
  if (!educationApi) { try { educationApi = JSON.parse(fs.readFileSync(path.join(configDir, 'environment.json'), 'utf8')).educationApi || ''; } catch { /* asked below */ } }
  const api = new StationApi({ getConfig: () => ({ educationApi }) });
  const enrollmentCode = dryRun ? '' : (process.env.VISTA_ENROLLMENT_CODE || await ask('One-time enrolment code from the Web (Devices): '));
  const result = await adoptPhysicalIdentity({ configDir, api, enrollmentCode, dryRun, agentDir: argument('--agent-dir'), python: argument('--python') });
  if (result.dryRun) console.log(`OK (nothing written). This Station serves robot ${result.robotId} of school ${result.organizationId}; current device ${result.currentDeviceId || 'none'}.`);
  else {
    console.log(`Adopted device ${result.deviceId} for robot ${result.robotId}.`);
    console.log(`Identity file: ${result.identityFile}`);
    console.log(`Previous execution.json kept as: ${result.backup}`);
    console.log(`Previous device ${result.previousDeviceId || 'none'} was NOT suspended or changed. Restart VISTA Lab Station to use the new identity.`);
  }
})().catch((error) => { console.error(`FAILED: ${error.message}`); process.exit(1); });
