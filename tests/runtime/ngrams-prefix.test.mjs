import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
test('actual Workers runtime preserves late matches in a clipped gzip prefix and rejects corrupt full gzip',{timeout:30000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-ngrams-prefix-'));let mf,corrupt=false;
 const lines=Array.from({length:4096},(_,i)=>String(i+1)+'\t'+(i===2000?'disease term appears here':createHash('sha256').update(String(i)).digest('hex')+' ordinary context here')+'\t1\n').join('');
 const full=gzipSync(lines),prefix=full.subarray(0,full.length-8),bad=Buffer.from(full);bad[bad.length-5]^=255;
 const toc=gzipSync(JSON.stringify({ID:2001,url:'https://news.example.com/body-evidence',title:'Body evidence',lang:'en'})+'\n');
 try{
  await build({entryPoints:['tests/fixtures/ngrams-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],outboundService:async request=>new Response(request.url.endsWith('.toc.json.gz')?toc:corrupt?bad:prefix,{headers:{'x-fixture-clipped':!request.url.endsWith('.toc.json.gz')&&!corrupt?'1':'0'}})}));
  const call=async()=>{const r=await mf.dispatchFetch('https://fixture.example/',{method:'POST',body:JSON.stringify({query:'disease',batches:['20260630201600'],timespan:'52w',limit:1})});assert.equal(r.status,200);return r.json();};
  const valid=await call();assert.equal(valid.results.length,1,JSON.stringify(valid.errors));assert.equal(valid.results[0].document_id,2001);assert.ok(valid.coverage.files_read[0].ngrams_scan.decompressed_bytes>50000);assert.equal(valid.coverage.files_read[0].ngrams_scan.gzip_integrity_verified,false);
  corrupt=true;const invalid=await call();assert.equal(invalid.results.length,0);assert.ok(invalid.errors.some(e=>e.code==='INVALID_RESPONSE'));
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});
