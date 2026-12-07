import test from 'node:test';
import assert from 'node:assert/strict';
import {canonicalSource,mergeEvidence} from '../src/providers/aggregate.js';
import {dedupeContent,verifyClaims} from '../src/core/evidence-analysis.js';
import {sourceKey,versionIdentity} from '../src/core/source-url.js';

// D16: source URL identity. Only proven tracking parameters and routing details are
// aliases; every other byte of a URL, and every explicit version or edition, is identity.
const body=Array.from({length:40},(_,i)=>'Install the client library and configure the service account step '+i+'.').join(' ');
const page=(url,extra={})=>({url,title:'Install',content:body,...extra});
const urlsOf=rows=>rows.map(r=>r.source_urls);

test('canonicalSource keeps every non-tracking parameter byte for byte, in order',()=>{
 const signed='https://bucket.s3.amazonaws.com/report.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIA/20261201/us-east-1/s3/aws4_request&X-Amz-Date=20261201T000000Z&X-Amz-Expires=300&X-Amz-SignedHeaders=host&X-Amz-Signature=0a1b2c';
 assert.equal(canonicalSource(signed+'&utm_source=newsletter'),signed+'&utm_source=newsletter');
 assert.equal(canonicalSource('https://cdn.example.com/f?utm_medium=x&sig=a/b+c~d%20e&token=abc==&se=2026-12-06T00:00:00Z'),'https://cdn.example.com/f?utm_medium=x&sig=a/b+c~d%20e&token=abc==&se=2026-12-06T00:00:00Z');
 assert.equal(canonicalSource('https://eur-lex.europa.eu/legal-content/FR/TXT/?uri=CELEX:32024R1689&utm_source=x&fbclid=1'),'https://eur-lex.europa.eu/legal-content/FR/TXT/?uri=CELEX:32024R1689');
 // Order is meaningful (sorting would break it), as are valueless and repeated keys.
 assert.equal(canonicalSource('https://example.com/s?b=2&a=1&utm_campaign=c&a=0&c=3'),'https://example.com/s?b=2&a=1&a=0&c=3');
 assert.equal(canonicalSource('https://example.com/dl?download&gclid=9'),'https://example.com/dl?download');
 // Without tracking parameters the URL is returned exactly as parsed.
 for(const u of ['https://example.com/s?q=a%2Fb&sig=x/y&k=%7E','https://example.com/s?z=1&a=2','https://example.com/a?'])assert.equal(canonicalSource(u),u);
});

test('canonicalSource removes only proven tracking parameters and routing details',()=>{
 assert.equal(canonicalSource('https://example.com/a?id=7&utm_source=s&UTM_Medium=m&fbclid=f&gclid=g&msclkid=k&mc_cid=c&mc_eid=e'),'https://example.com/a?id=7');
 assert.equal(canonicalSource('https://example.com/a?utm_source=s&fbclid=f'),'https://example.com/a');
 assert.equal(canonicalSource('HTTPS://Docs.Example.COM:443/a/b?x=1#install'),'https://docs.example.com/a/b?x=1');
 // Version and Git-ref selectors are identity, not tracking.
 for(const u of ['https://github.com/o/r/blob/x.md?ref=v2.0','https://docs.example.com/a?version=3','https://docs.example.com/a?edition=enterprise','https://learn.example.com/a?view=azure-cli-2.0'])assert.equal(canonicalSource(u),u);
});

test('mergeEvidence preserves potentially signed tracking parameters rather than breaking signatures',()=>{
 const signed='https://cdn.example.com/f.pdf?sig=a/b+c&exp=2026-12-06T00:00:00Z';
 const out=mergeEvidence([{provider:'tavily',query:'q',results:[{url:signed,title:'F',content:'x'}]},{provider:'jina',query:'q',results:[{url:signed+'&utm_source=feed',title:'F',content:'x'}]}]);
 assert.equal(out.length,2);
 assert.deepEqual(new Set(out.map(r=>r.url)),new Set([signed,signed+'&utm_source=feed']));
});

test('mergeEvidence keeps the URLs a source was cited from',()=>{
 const cited='https://example.org/report?id=1&utm_source=mail#section-2';
 const [row]=mergeEvidence([{provider:'tavily',query:'q',results:[{url:cited,title:'R',content:'x'}]},{provider:'jina',query:'q',results:[{url:'https://example.org/report?id=1',title:'R',content:'x'}]}]);
 assert.equal(row.url,'https://example.org/report?id=1');
 assert.deepEqual(row.original_urls,[cited]);
 // A URL cited as it is records nothing extra.
 const [plain]=mergeEvidence([{provider:'jina',query:'q',results:[{url:'https://example.org/plain',title:'P',content:'x'}]}]);
 assert.equal(plain.original_urls,undefined);
});

test('mergeEvidence never joins different explicit versions',()=>{
 const out=mergeEvidence([{provider:'jina',query:'q',results:[
  {url:'https://docs.example.com/guide?version=1',title:'Guide',content:'x'},
  {url:'https://docs.example.com/guide?version=2',title:'Guide',content:'x'},
  {url:'https://docs.example.com/v1/guide/',title:'Guide',content:'x'},
  {url:'https://docs.example.com/v2/guide',title:'Guide',content:'x'}]}],10,10);
 assert.equal(out.length,4);
});

test('dedupeContent keeps identical pages of different versions and editions apart',()=>{
 const pairs=[
  ['https://docs.example.com/v1/install','https://docs.example.com/v2/install'],
  ['https://docs.example.com/install?version=1','https://docs.example.com/install?version=2'],
  ['https://docs.example.com/docs/3.x/install','https://docs.example.com/docs/4.x/install'],
  ['https://project.readthedocs.io/en/stable/install.html','https://project.readthedocs.io/en/latest/install.html'],
  ['https://docs.python.org/3.11/install.html','https://docs.python.org/3.12/install.html'],
  ['https://docs.github.com/en/enterprise-server@3.10/install','https://docs.github.com/en/enterprise-cloud@latest/install'],
  ['https://docs.github.com/en/enterprise-server@3.10/install','https://docs.github.com/en/enterprise-server@3.11/install'],
  ['https://docs.example.com/community/install','https://docs.example.com/enterprise/install'],
  ['https://docs.example.com/install?edition=community','https://docs.example.com/install?edition=enterprise'],
  ['https://github.com/o/r/blob/main/INSTALL.md','https://github.com/o/r/blob/v1.2.0/INSTALL.md'],
  ['https://mirror.example.net/v1/install','https://docs.example.com/v2/install']
 ];
 for(const [a,b] of pairs){
  const rows=dedupeContent([page(a),page(b)]);
  assert.equal(rows.length,2,a+' / '+b);
  assert.deepEqual(rows.map(r=>r.url),[a,b]);
  assert.deepEqual(rows[0].version_variant_urls,[b]);assert.deepEqual(rows[1].version_variant_urls,[a]);
 }
});

test('dedupeContent still merges mirrors and routing aliases of one version',()=>{
 // Same version on two hosts, a mirror without a stated version, a tracking alias and a fragment.
 const rows=dedupeContent([page('https://docs.example.com/v2/install'),page('https://mirror.example.net/v2/install'),page('https://copy.example.org/install')]);
 assert.equal(rows.length,1);assert.equal(rows[0].mirror_count,2);
 const alias=dedupeContent([{url:'https://example.com/a?id=1',content:'Short snippet A'},{url:'https://example.com/a?id=1&utm_source=x',content:'Short snippet B'},{url:'https://example.com/a?id=1#top',content:'Short snippet C'}]);
 assert.equal(alias.length,1);assert.equal(alias[0].duplicate_method,'same_source_url');
 assert.equal(alias[0].mirror_count,0,'aliases of one source are not mirrors');
 // Original citation URLs survive, including the tracking alias and the fragment.
 assert.deepEqual(alias[0].source_urls,['https://example.com/a?id=1','https://example.com/a?id=1&utm_source=x']);
 assert.deepEqual(alias[0].original_urls,['https://example.com/a?id=1#top']);
 // Signed values are identity: a different signature is a different URL.
 assert.equal(dedupeContent([{url:'https://cdn.example.com/f?sig=a/b',content:'Short A'},{url:'https://cdn.example.com/f?sig=a%2Fb',content:'Short B'}]).length,2);
});

test('dedupeContent groups are pairwise compatible, never a transitive union across versions',()=>{
 const v1=page('https://docs.example.com/v1/install'),plain=page('https://mirror.example.net/install'),v2=page('https://docs.example.com/v2/install');
 for(const order of [[v1,plain,v2],[plain,v1,v2],[plain,v2,v1],[v2,v1,plain]]){
  const rows=dedupeContent(order);
  assert.equal(rows.length,2,order.map(r=>r.url).join(' '));
  for(const r of rows)assert.ok(!(r.source_urls.some(u=>u.includes('/v1/'))&&r.source_urls.some(u=>u.includes('/v2/'))),JSON.stringify(urlsOf(rows)));
 }
 // A bridge record listing both versions as its own URLs cannot join them either.
 const a={url:'https://docs.example.com/v1/x',content:'Short A'},b={url:'https://docs.example.com/v2/x',content:'Short B'};
 const bridge={url:'https://docs.example.com/x',source_urls:[a.url,b.url],content:'Short C'};
 const rows=dedupeContent([a,b,bridge]);
 for(const r of rows)assert.ok(!(r.source_urls.includes(a.url)&&r.source_urls.includes(b.url)&&r.url!==bridge.url),JSON.stringify(urlsOf(rows)));
 assert.equal(rows.filter(r=>r.source_urls.includes(a.url)&&r.source_urls.includes(b.url)).length<=1,true);
 // Compatible bridges still connect transitively (unchanged behaviour).
 const x={url:'https://one.example/',content:'Short X'},y={url:'https://two.example/',content:'Short Y'};
 assert.equal(dedupeContent([x,y,{...x,source_urls:[y.url]}]).length,1);
});

test('fuzzed families never contain two versions or editions',()=>{
 let seed=11;const r=()=>((seed=Math.imul(seed^seed>>>15,2246822507)+1013904223|0)>>>0)/4294967296;
 const variants=['v1/','v2/','','docs/3.x/','docs/4.x/','en/stable/','en/latest/'],hosts=['docs.example.com','mirror.example.net','copy.example.org'];
 for(let n=0;n<200;n++){
  const rows=Array.from({length:3+Math.floor(r()*6)},()=>{
   const v=variants[Math.floor(r()*variants.length)],q=r()<0.3?'?version='+(1+Math.floor(r()*2)):'';
   const row=page('https://'+hosts[Math.floor(r()*hosts.length)]+'/'+v+'install'+q+(r()<0.2?(q?'&':'?')+'utm_source=x':''));
   // A record's own URLs state one version; any mixed family is made by deduplication.
   if(r()<0.3)row.source_urls=['https://'+hosts[0]+'/'+v+'install'+q];
   return row;
  });
  for(const family of dedupeContent(rows)){
   const versions=new Set(),queryVersions=new Set();
   for(const u of family.source_urls){const p=new URL(u);const m=/\/(v\d|\d\.x|stable|latest)\//.exec(p.pathname);if(m)versions.add(m[1]);if(p.searchParams.get('version'))queryVersions.add(p.searchParams.get('version'));}
   assert.ok(versions.size<=1&&queryVersions.size<=1,JSON.stringify(family.source_urls));
  }
 }
});

test('dedupeContent keeps every member\'s cited URLs',()=>{
 const merged=mergeEvidence([
  {provider:'jina',query:'q',results:[{url:'https://one.example/report?utm_source=a',title:'R',content:body}]},
  {provider:'tavily',query:'q',results:[{url:'https://two.example/report#p3',title:'R',content:body}]}],10,10,20000);
 assert.equal(merged.length,2);
 const [family]=dedupeContent(merged);
 assert.deepEqual(family.source_urls,['https://one.example/report','https://two.example/report']);
 assert.deepEqual(family.original_urls,['https://one.example/report?utm_source=a','https://two.example/report#p3']);
});

test('identical text under two versions is not independent corroboration',()=>{
 const text=body+' The client supports 12 regions.';
 const a={url:'https://docs.example.com/v1/regions',content:text},b={url:'https://mirror.example.net/v2/regions',content:text};
 const claim=row=>({subject:'The client',metric:'regions',value:'12',source_url:row.url,quote:'The client supports 12 regions.'});
 const result=verifyClaims([a,b],[claim(a),claim(b)]);
 assert.equal(result.claims[0].values[0].distinct_content_families,1);
 assert.equal(result.claims[0].status,'single_evidence_family');
});

test('explicit Git refs, docs views, and case-sensitive ref values distinguish versions',()=>{
 for(const [a,b] of [
 ['https://github.com/o/r/blob/release-1/INSTALL.md','https://github.com/o/r/blob/release-2/INSTALL.md'],
 ['https://learn.microsoft.com/en-us/dotnet?a=1&view=net-8.0','https://learn.microsoft.com/en-us/dotnet?a=1&view=net-9.0'],
 ['https://gitlab.com/o/r?ref=Release','https://gitlab.com/o/r?ref=release']])assert.equal(dedupeContent([page(a),page(b)]).length,2);
 assert.equal(dedupeContent([page('https://docs.example.com/v2/install'),page('https://mirror.example.net/install?version=2')]).length,1);
 assert.equal(dedupeContent([page('https://example.com/install?ref=news'),page('https://mirror.example.net/install?ref=mail')]).length,1);
 assert.equal(canonicalSource('https://example.com/a?utm_source=x&'), 'https://example.com/a?');
});
test('conflicting version record cannot merge with an unversioned identical copy',()=>{
 const a=page('https://docs.example.com/install',{source_urls:['https://docs.example.com/v1/install','https://docs.example.com/v2/install']});
 assert.equal(dedupeContent([a,page('https://mirror.example.com/install')]).length,2);
});
test('short version excerpts are not independent, and sensitive fragments are stripped',()=>{
 const text='The client supports 12 regions.';
 const a={url:'https://docs.example.com/v1/regions',content:text},b={url:'https://mirror.example.net/v2/regions',content:text};
 const claim=row=>({subject:'The client',metric:'regions',value:'12',source_url:row.url,quote:text});
 assert.equal(verifyClaims([a,b],[claim(a),claim(b)]).claims[0].values[0].distinct_content_families,1);
 const rows=mergeEvidence([{provider:'jina',query:'q',results:[{url:'https://example.com/a#access_token=secret',title:'A',content:text}]}]);
 assert.equal(rows[0].original_urls,undefined);
 const r={url:'https://example.com/a',original_urls:['https://example.com/a?utm_source=x#section-2'],content:text};
 assert.equal(verifyClaims([r],[{...claim(r),source_url:r.original_urls[0]}]).claims.length,1);
});

test('contradictory path and query selectors never form a shared version family',()=>{
 const a=page('https://docs.example.com/v2/install?version=1'),b=page('https://mirror.example.net/v1/install?version=2');
 assert.equal(dedupeContent([a,b]).length,2);
});
test('deduplication never emits a sensitive fragment on the primary citation',()=>{
 const [row]=dedupeContent([page('https://example.com/a#access_token=secret')]);
 assert.equal(row.url,'https://example.com/a');assert.equal(row.original_urls,undefined);
});

// Spec §5.5 and §22: Tavily returned iana.org/domains/reserved with diagnostic parameters.
const IANA=['https://www.iana.org/domains/reserved?hermes_probe=1791820710-3','https://www.iana.org/domains/reserved?direct_tavily_verify=20260812e','https://www.iana.org/domains/reserved?hermes_recovery_probe=20261117'];
test('diagnostic and probe parameters are not content: the IANA variants are one result',()=>{
 for(const u of IANA)assert.equal(canonicalSource(u),'https://www.iana.org/domains/reserved');
 const rows=mergeEvidence([{provider:'tavily',query:'IANA reserved example domains',results:IANA.map(url=>({url,title:'IANA-managed Reserved Domains',content:'Reserved domains.'}))}]);
 assert.equal(rows.length,1);
 assert.equal(rows[0].url,'https://www.iana.org/domains/reserved');
 // Provenance: every URL the provider returned is kept.
 assert.deepEqual(rows[0].original_urls,IANA);
 const [family]=dedupeContent(rows);assert.deepEqual(family.original_urls,IANA);
 assert.equal(canonicalSource('https://example.com/a?id=7&hermes_probe=1&page=2'),'https://example.com/a?id=7&page=2');
});

test('content-defining, token-bearing and signed parameters are never treated as diagnostic',()=>{
 for(const u of [
  'https://example.com/list?page=2','https://example.com/a?lang=fr','https://example.com/a?hl=ar','https://docs.example.com/a?version=3',
  'https://example.com/item?id=7','https://example.com/s?q=probe','https://example.com/s?start=10','https://eur-lex.europa.eu/legal-content/FR/TXT/?uri=CELEX:32024R1689',
  // A single probe word, a long token value, and a probe-named value in a signed URL.
  'https://example.com/a?verify=1','https://example.com/a?probe=1','https://example.com/confirm?email_verify=9f86d081884c7d659a2feaa0c55ad015a3bf4f1b',
  'https://cdn.example.com/f.pdf?hermes_probe=1&X-Amz-Signature=0a1b2c'
 ])assert.equal(canonicalSource(u),u);
 const signed='https://cdn.example.com/f.pdf?hermes_probe=1&X-Amz-Signature=0a1b2c';
 assert.equal(mergeEvidence([{provider:'tavily',query:'q',results:[{url:signed,title:'F',content:'x'},{url:'https://cdn.example.com/f.pdf?X-Amz-Signature=0a1b2c',title:'F',content:'x'}]}]).length,2);
});

test('fetch, citation and comparison forms are separate',()=>{
 // Comparison: RFC 3986 percent-encoding equivalents are one source; reserved escapes are not.
 assert.equal(sourceKey('https://example.com/~a?x=%7e'),sourceKey('https://example.com/%7Ea?x=~'));
 assert.equal(sourceKey('https://example.com/a?x=%c3%a9'),'https://example.com/a?x=%C3%A9');
 assert.notEqual(sourceKey('https://example.com/a?x=a%2Fb'),sourceKey('https://example.com/a?x=a/b'));
 const rows=mergeEvidence([{provider:'jina',query:'q',results:[{url:'https://example.com/%7Ea?x=%c3%a9#intro',title:'A',content:'x'}]},{provider:'tavily',query:'q',results:[{url:'https://example.com/~a?x=%C3%A9',title:'A',content:'x'}]}]);
 assert.equal(rows.length,1);
 // Fetch: each provider URL keeps its bytes; citation keeps the safe fragment.
 assert.deepEqual([rows[0].url,...rows[0].alternate_urls].sort(),['https://example.com/%7Ea?x=%c3%a9','https://example.com/~a?x=%C3%A9']);
 assert.deepEqual(rows[0].original_urls,['https://example.com/%7Ea?x=%c3%a9#intro']);
});

test('a claim citing a diagnostic or fragment variant resolves to its source record',()=>{
 const text='The domains example.com, example.net and example.org are reserved for documentation, 3 domains in total.';
 const rows=mergeEvidence([{provider:'tavily',query:'q',results:[...IANA.map(url=>({url,title:'IANA',content:text})),{url:'https://www.iana.org/domains/reserved#section-2',title:'IANA',content:text}]}],10,10,20000);
 const claims=[...IANA,'https://www.iana.org/domains/reserved#section-2'].map(source_url=>({subject:'The domains',metric:'reserved',value:'3',source_url,quote:text}));
 const result=verifyClaims(rows,claims);
 assert.equal(result.rejected.length,0,JSON.stringify(result.rejected));
 assert.equal(result.claims[0].values[0].distinct_content_families,1);
});

test('versioned documentation subdomains: no false merges, no false splits',()=>{
 const k=v=>'https://v1-'+v+'.docs.kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/';
 assert.deepEqual(versionIdentity(k(33)),{version:'1.33'});
 assert.deepEqual(versionIdentity('https://v2.vuejs.org/guide/'),{version:'2'});
 // A registrable name and ordinary subdomains are not versions.
 for(const u of ['https://v8.dev/docs/x','https://vpn1.example.com/x','https://v2ex.example.com/x','https://www.example.com/x'])assert.deepEqual(versionIdentity(u),{},u);
 // False merge: identical pages of Kubernetes 1.33 and 1.34 stay apart, linked as variants.
 const split=dedupeContent([page(k(33)),page(k(34))]);
 assert.equal(split.length,2);
 assert.deepEqual(split[0].version_variant_urls,[k(34)]);
 // False split: the same version (aliases, a path-stated copy) and unversioned mirrors merge.
 for(const other of [k(33)+'?utm_source=x','https://mirror.example.net/v1.33/pod-lifecycle/','https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/'])
  assert.equal(dedupeContent([page(k(33)),page(other)]).length,1,other);
 assert.equal(dedupeContent([page('https://v8.dev/docs/x'),page('https://mirror.example.net/v8-docs/x')]).length,1);
});

test('a provider section link passed as original_urls reaches the merged row and its family',()=>{
 // Jina and YOU.com adapters return the fragment-free url plus the cited section link.
 const rows=mergeEvidence([{provider:'jina',query:'q',results:[{url:'https://example.com/a',original_urls:['https://example.com/a#section-2','https://other.example/b#x'],title:'A',content:'x'}]}]);
 assert.deepEqual(rows[0].original_urls,['https://example.com/a#section-2'],'only citations of the same source are kept');
 assert.deepEqual(dedupeContent(rows)[0].original_urls,['https://example.com/a#section-2']);
});
