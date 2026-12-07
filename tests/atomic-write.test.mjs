import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {writeFilesAtomic} from '../scripts/lib/atomic-write.mjs';
test('a failed write of one artifact leaves the whole pair unchanged and no temp files',()=>{
 const dir=mkdtempSync(join(tmpdir(),'benchmark-pair-'));
 try{
  const a=join(dir,'results.json'),b=join(dir,'report.md');
  writeFileSync(a,'old JSON');writeFileSync(b,'old Markdown');
  // The Markdown target cannot be staged (its directory does not exist): the JSON must not be replaced.
  assert.throws(()=>writeFilesAtomic([[a,'new JSON'],[join(dir,'missing','report.md'),'new Markdown']]),/ENOENT/);
  assert.equal(readFileSync(a,'utf8'),'old JSON');assert.equal(readFileSync(b,'utf8'),'old Markdown');
  assert.deepEqual(readdirSync(dir).sort(),['report.md','results.json']);
  writeFilesAtomic([[a,'new JSON'],[b,'new Markdown']]);
  assert.equal(readFileSync(a,'utf8'),'new JSON');assert.equal(readFileSync(b,'utf8'),'new Markdown');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
