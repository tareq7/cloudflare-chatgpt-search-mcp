// Deterministic telemetry replay CLI. No network, no provider keys.
//   node scripts/benchmarks/telemetry-replay.mjs [--fixture f.json] [--expected e.json] [--check] [--output out.json]
// --check compares the canonical report SHA-256 with the pinned expected report.
import {parseArgs} from 'node:util';
import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {replay,assertNoRawEvidence,stableJson,sha256} from '../lib/replay.mjs';
const {values}=parseArgs({args:process.argv.slice(2),options:{fixture:{type:'string'},expected:{type:'string'},output:{type:'string'},check:{type:'boolean',default:false}},strict:true,allowPositionals:false});
for(const name of ['fixture','expected','output'])if(values[name]!==undefined&&!values[name].trim())throw new Error('--'+name+' requires a non-empty operand');
const fixturePath=values.fixture??fileURLToPath(new URL('../../tests/fixtures/telemetry-replay.json',import.meta.url));
const expectedPath=values.expected??(values.fixture===undefined?fileURLToPath(new URL('../../tests/fixtures/telemetry-replay.expected.json',import.meta.url)):undefined);
// Guard against accidental network use: replay is pure computation.
globalThis.fetch=()=>{throw new Error('Telemetry replay must not perform network requests');};
const fixtureText=await readFile(fixturePath,'utf8'),fixture=JSON.parse(fixtureText);
const report=replay(fixture);assertNoRawEvidence(report,fixture);
const result={...report,fixture_sha256:sha256(fixtureText),report_sha256:sha256(stableJson(report))};
if(values.check){
 if(!expectedPath)throw new Error('--check with a custom --fixture requires --expected');
 const expected=JSON.parse(await readFile(expectedPath,'utf8'));
 if(expected.fixture_sha256!==result.fixture_sha256)throw new Error('Replay fixture changed; review and intentionally regenerate the expected report');
 if(expected.report_sha256!==result.report_sha256||stableJson({...expected,fixture_sha256:undefined,report_sha256:undefined})!==stableJson({...result,fixture_sha256:undefined,report_sha256:undefined}))throw new Error('Telemetry replay drift: computed report differs from pinned expected report');
}
const output=JSON.stringify(result,null,2)+'\n';
if(values.output)await writeFile(values.output,output);
process.stdout.write(output);
