import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {waybackAvailable,bulkFallback} from '../src/providers/archive-fallbacks.js';
import {extractWarc} from '../src/providers/common-crawl.js';
import {githubSearch} from '../src/search.js';

const stamp='20261201000000';
const available=original=>async()=>({text:JSON.stringify({archived_snapshots:{closest:{available:true,status:'200',timestamp:stamp,url:'https://web.archive.org/web/'+stamp+'/'+original}}})});
test('Wayback compares query tuples without decoded delimiter collisions',async()=>{
 const pairs=[
  ['https://example.com/resource?a=1%26b%3D2','https://example.com/resource?a=1&b=2'],
  ['https://example.com/resource?a%3Db=1','https://example.com/resource?a=b%3D1'],
  ['https://example.com/resource?tag=one&tag=two','https://example.com/resource?tag=two&tag=one']
 ];
 for(const [target,other]of pairs)await assert.rejects(waybackAvailable(available(other),target),e=>e.code==='INVALID_RESPONSE');
 const expected='http://www.example.com/resource/?b=2&a=one&a=two';
 const x=await waybackAvailable(available(expected),'https://example.com/resource?a=one&b=2&a=two');
 assert.equal(x.length,1);assert.equal(x[0].url,expected);
});
function warc({target='https://example.com/café/東京',body=Buffer.from('Historical UTF-8 target'),mime='text/plain; charset=utf-8',httpExtra=''}={}){
 const http=Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: '+mime+'\r\nContent-Length: '+body.length+'\r\n'+httpExtra+'\r\n'),body]);
 const header='WARC/1.1\r\nWARC-Type: response\r\nWARC-Target-URI: '+target+'\r\nContent-Type: application/http; msgtype=response\r\nContent-Length: '+http.length+'\r\n\r\n';
 const bytes=gzipSync(Buffer.concat([Buffer.from(header),http,Buffer.from('\r\n\r\n')]));
 const capture={url:target,collection:'CC-MAIN-2026-47',warc_file:'crawl-data/CC-MAIN-2026-47/segments/test/warc/test.warc.gz',offset:'0',length:String(bytes.length)};
 return {capture,read:async()=>({status:206,body:bytes,headers:new Headers({'content-range':'bytes 0-'+(bytes.length-1)+'/'+bytes.length})})};
}
test('WARC UTF-8 headers preserve Unicode target URI while opaque HTTP values remain readable',async()=>{
 const {capture,read}=warc({httpExtra:'X-Legacy: \u0080\r\n'});
 const page=await extractWarc(read,capture);
 assert.equal(page.url,new URL(capture.url).href);assert.equal(page.content,'Historical UTF-8 target');
});
test('XHTML uses XML encoding declaration when HTTP and meta charset are absent',async()=>{
 const xml='<?xml version="1.0" encoding="windows-1252"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Caf'+String.fromCharCode(0xe9)+'</title></head><body><main>Caf'+String.fromCharCode(0xe9)+' historique</main></body></html>';
 const {capture,read}=warc({target:'https://example.com/xhtml',body:Buffer.from(xml,'latin1'),mime:'application/xhtml+xml'});
 const page=await extractWarc(read,capture);
 assert.equal(page.title,'Café');assert.equal(page.content,'Café historique');
});
async function mocked(body,run){
 const original=globalThis.fetch;globalThis.fetch=async()=>Response.json(body);
 try{return await run();}finally{globalThis.fetch=original;}
}
test('GitHub validates the search envelope instead of reporting malformed data as empty',async()=>{
 for(const body of [null,[],{}, {items:null},{items:{}},{items:'not-an-array'}]){
  await mocked(body,()=>assert.rejects(githubSearch({},{query:'fixture'}),e=>e.code==='INVALID_RESPONSE'));
 }
});
test('GitHub skips malformed rows while retaining valid public items',async()=>{
 const good={full_name:'owner/repo',html_url:'https://github.com/owner/repo',description:'A public repo'};
 const body={items:[null,7,'bad',[],{}, {full_name:'bad',html_url:4},{full_name:'bad',html_url:'https://github.com/bad',repository:7},{...good,private:true},good],total_count:9};
 const value=await mocked(body,()=>githubSearch({},{query:'fixture'}));
 assert.deepEqual(value.results.map(r=>r.name),['owner/repo']);assert.equal(value.total_count,9);
});
test('GDELT fallback deliberately admits429 and excludes400/404 query errors',()=>{
 assert.equal(bulkFallback({status:429}),true);
 assert.equal(bulkFallback({status:400}),false);assert.equal(bulkFallback({status:404}),false);
});

test('WARC archived HTML detects a UTF-16 BOM without HTTP charset',async()=>{
 const html='<html><head><title>Café 東京</title></head><body><main>Historical café 東京</main></body></html>';
 const {capture,read}=warc({target:'https://example.com/bom',body:Buffer.concat([Buffer.from([255,254]),Buffer.from(html,'utf16le')]),mime:'text/html'});
 const page=await extractWarc(read,capture);assert.equal(page.title,'Café 東京');assert.equal(page.content,'Historical café 東京');
});

test('Wayback cannot confuse encoded percent signs with encoded slash',async()=>{
 const target='https://example.com/a%252Fb',original='https://example.com/a%2Fb',timestamp='20261127000000';
 const read=async()=>({text:JSON.stringify({archived_snapshots:{closest:{available:true,status:'200',timestamp,url:'https://web.archive.org/web/'+timestamp+'/'+original}}})});
 await assert.rejects(waybackAvailable(read,target),{code:'INVALID_RESPONSE'});
});

test('unknown archive charset uses UTF-8 fallback and BOM wins over a header',async()=>{
 for(const mime of ['text/plain; charset=unknown-label','text/plain; charset=windows-1251']){
  const {capture,read}=warc({target:'https://example.com/charset',body:Buffer.concat([Buffer.from([239,187,191]),Buffer.from('Café 東京')]),mime});
  assert.equal((await extractWarc(read,capture)).content,'Café 東京');
 }
 const {capture,read}=warc({target:'https://example.com/unknown',body:Buffer.from('Café 東京'),mime:'text/plain; charset=unknown-label'});
 assert.equal((await extractWarc(read,capture)).content,'Café 東京');
});
