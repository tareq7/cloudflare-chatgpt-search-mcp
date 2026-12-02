import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
// Runs the real SearchCoordinator against node:sqlite with Workers-only
// packages stubbed, in a child process so the loader cannot affect other tests.
const root=fileURLToPath(new URL('..',import.meta.url));
// Asynchronous spawn: the runner's event loop stays free while the child works (spawnSync froze the whole test
// process, so a slow or stuck child starved every other test in it). stdin is closed, output is captured, and a
// hung child is killed after a bound with its partial output reported rather than silently timing out.
const BOUND_MS=60000;
function runScenario(){
 return new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,['--no-warnings','--import','./tests/helpers/coordinator-stub-register.mjs','tests/helpers/coordinator-telemetry-scenario.mjs'],{cwd:root,stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8').on('data',d=>{stdout+=d;});child.stderr.setEncoding('utf8').on('data',d=>{stderr+=d;});
  const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('scenario exceeded '+BOUND_MS+' ms\nstdout: '+stdout+'\nstderr: '+stderr));},BOUND_MS);
  child.on('error',error=>{clearTimeout(timer);reject(error);});
  child.on('close',status=>{clearTimeout(timer);resolve({status,stdout,stderr});});
 });
}
test('coordinator separates production, synthetic, test and legacy telemetry with bounded histograms',async()=>{
 const r=await runScenario();
 assert.equal(r.status,0,r.stderr||r.stdout);
 assert.match(r.stdout,/COORDINATOR_TELEMETRY_OK/);
});
