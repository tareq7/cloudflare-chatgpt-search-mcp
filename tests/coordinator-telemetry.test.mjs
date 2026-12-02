import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
// Runs the real SearchCoordinator against node:sqlite with Workers-only
// packages stubbed, in a child process so the loader cannot affect other tests.
const root=fileURLToPath(new URL('..',import.meta.url));
test('coordinator separates production, synthetic, test and legacy telemetry with bounded histograms',()=>{
 const r=spawnSync(process.execPath,['--no-warnings','--import','./tests/helpers/coordinator-stub-register.mjs','tests/helpers/coordinator-telemetry-scenario.mjs'],{cwd:root,encoding:'utf8',timeout:60000});
 assert.equal(r.status,0,r.stderr||r.stdout);
 assert.match(r.stdout,/COORDINATOR_TELEMETRY_OK/);
});
