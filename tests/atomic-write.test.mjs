import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,mkdirSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {writeFilesAtomic} from '../scripts/lib/atomic-write.mjs';
test('failed staging preserves both original artifacts and cleans temp files',()=>{
 const dir=mkdtempSync(join(tmpdir(),'benchmark-pair-'));
 try{
  const a=join(dir,'results.json'),b=join(dir,'report.md');
  writeFileSync(a,'old JSON');mkdirSync(b);
  assert.throws(()=>writeFilesAtomic([[a,'new JSON'],[b,'new Markdown']]),/regular file/);
  assert.equal(readFileSync(a,'utf8'),'old JSON');assert.deepEqual(readdirSync(dir).sort(),['report.md','results.json']);
  rmSync(b,{recursive:true});writeFileSync(b,'old Markdown');
  writeFilesAtomic([[a,'new JSON'],[b,'new Markdown']]);
  assert.equal(readFileSync(a,'utf8'),'new JSON');assert.equal(readFileSync(b,'utf8'),'new Markdown');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
