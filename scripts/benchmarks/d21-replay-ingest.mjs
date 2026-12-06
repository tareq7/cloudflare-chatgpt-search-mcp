// Strict offline ingest of a recorded D21 replay into a judged pool. No network,
// no provider keys: it reads recorded files only.
//   node scripts/benchmarks/d21-replay-ingest.mjs --replay replay.json [--manifest m.json] [--holdout] [--output pool.json]
//   node scripts/benchmarks/d21-replay-ingest.mjs --check-manifest [--manifest m.json]
// The whole replay is validated before anything is written; on any rejection
// (budget, unknown usage or plan state, Brave result text, unknown query or
// hash) the exit status is non-zero and no output is produced. --holdout adds
// the holdout split; without it holdout records are refused. The output scores
// with judged-pool.mjs --pool. Format and rules: docs/benchmarks.md (D21).
import {parseArgs} from 'node:util';
import {readFileSync,realpathSync,statSync,existsSync} from 'node:fs';
import {resolve,dirname,basename,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {writeFileAtomic} from '../lib/atomic-write.mjs';
import {validateManifest,D21_LANGUAGES,D21_SPLITS} from '../lib/benchmark-manifest.mjs';
import {ingestReplay} from '../lib/replay-ingest.mjs';
import {sha256} from '../lib/replay.mjs';
// Guard against accidental network use: ingest is pure validation.
globalThis.fetch=()=>{throw new Error('D21 replay ingest must not perform network requests');};
// Parse errors are reported without the parser's excerpt of the file, which could
// quote result text from a rejected record.
const readJson=(path,name)=>{const bytes=readFileSync(path);try{return {bytes,data:JSON.parse(bytes)};}catch{throw new Error(name+' is not valid JSON: '+path);}};
try{
 const {values}=parseArgs({args:process.argv.slice(2),options:{manifest:{type:'string'},replay:{type:'string'},output:{type:'string'},holdout:{type:'boolean',default:false},'check-manifest':{type:'boolean',default:false}},strict:true,allowPositionals:false});
 for(const name of ['manifest','replay','output'])if(values[name]!==undefined&&!values[name].trim())throw new Error('--'+name+' requires a non-empty operand');
 const manifestPath=values.manifest??fileURLToPath(new URL('./d21-manifest.json',import.meta.url));
 const manifest=readJson(manifestPath,'Manifest').data;
 if(values['check-manifest']){
  if(values.replay!==undefined||values.output!==undefined||values.holdout)throw new Error('--check-manifest takes only --manifest');
  validateManifest(manifest);
  const count=(k,v)=>manifest.queries.filter(q=>q[k]===v).length;
  process.stdout.write('D21 manifest ok: '+manifest.queries.length+' queries ('+D21_LANGUAGES.map(l=>l+' '+count('language',l)).join(', ')+'; '+D21_SPLITS.map(s=>s+' '+count('split',s)).join(', ')+'), version '+manifest.version+', content_sha256 '+manifest.content_sha256+', budgets '+JSON.stringify(manifest.budgets)+'\n');
 }else{
  if(!values.replay?.trim())throw new Error('--replay is required (or --check-manifest)');
  const replay=readJson(values.replay,'Replay');
  const pool=ingestReplay(manifest,replay.data,{splits:values.holdout?['dev','holdout']:['dev']});
  pool.replay_sha256=sha256(replay.bytes);
  const output=JSON.stringify(pool,null,1)+'\n';
  if(values.output){
   const target=resolve(values.output);
   const canonical=existsSync(target)?realpathSync(target):join(realpathSync(dirname(target)),basename(target));
   for(const input of [manifestPath,values.replay]){
    const source=realpathSync(input);
    const sameFile=existsSync(target)&&statSync(target).dev===statSync(source).dev&&statSync(target).ino===statSync(source).ino;
    if(canonical===source||sameFile)throw new Error('Output must not overwrite either input file');
   }
   writeFileAtomic(values.output,output);
  }
  process.stdout.write(output);
 }
}catch(e){process.stderr.write(e.message+'\n');process.exitCode=1;}
