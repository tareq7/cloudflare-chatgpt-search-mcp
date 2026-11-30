import test from 'node:test';import assert from 'node:assert/strict';import {fetchPage,__test} from '../src/search.js';
test('page extraction reads article before navigation and decodes source text',async()=>{const old=globalThis.fetch;globalThis.fetch=async()=>new Response('<html><title>Fixture &amp; title</title><body><nav>'+('Navigation '.repeat(500))+'</nav><main><h1>CPU limits</h1><p>Free CPU time is 10 ms &amp; bounded.</p><script>secretScript()</script></main><footer>Footer clutter</footer></body></html>',{headers:{'content-type':'text/html'}});try{const page=await fetchPage({},{url:'https://example.com',max_chars:1000});assert.ok(page.content.startsWith('CPU limits'));assert.ok(page.content.includes('10 ms & bounded.'));assert.ok(!/Navigation|Footer clutter|secretScript/.test(page.content));assert.equal(page.title,'Fixture & title');assert.equal(page.extraction,'main');}finally{globalThis.fetch=old;}});
test('documentation bonus cannot rescue one matching term in a multi-term technical query',()=>{const output=__test.postProcess([{title:'Cloudflare DNS documentation',description:'DNS reference',url:'https://developers.cloudflare.com/dns/'}],'Cloudflare Workers CPU time limits',[],5,'technical');assert.equal(output.results.length,0);});

test('optional table extraction preserves cell and row boundaries',async()=>{
 const old=globalThis.fetch;
 globalThis.fetch=async()=>new Response('<html><body><main><table><tr><th>Metric</th><th>Value</th></tr><tr><td>Latency</td><td>18 ms</td></tr></table></main></body></html>',{headers:{'content-type':'text/html'}});
 try{const page=await fetchPage({},{url:'https://example.com'},{includeTables:true});assert.deepEqual(page.table_rows[1].cells,['Latency','18 ms']);assert.ok(page.content.includes('Latency | 18 ms'));}finally{globalThis.fetch=old;}
});
test('nested table rows belong only to their nearest table',async()=>{
 const old=globalThis.fetch;globalThis.fetch=async()=>new Response('<html><body><main><table><tr><td>Outer value<table><tr><td>Inner value</td></tr></table></td></tr></table></main></body></html>',{headers:{'content-type':'text/html'}});
 try{const p=await fetchPage({},{url:'https://example.com'},{includeTables:true});assert.equal(p.table_rows.length,2);assert.deepEqual(p.table_rows.map(r=>r.cells),[['Outer value'],['Inner value']]);}finally{globalThis.fetch=old;}
});
