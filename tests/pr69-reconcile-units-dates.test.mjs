import test from 'node:test';
import assert from 'node:assert/strict';
import {load} from 'cheerio';
import {extractPageDates} from '../src/core/page-dates.js';

// Unit coverage for page-dates (ported from PR69 and adapted).
test('extractPageDates reads each date from its own property and basis',()=>{
 const ld=(o,extra='')=>load('<html><head>'+extra+'<script type="application/ld+json">'+JSON.stringify(o)+'</script></head><body></body></html>');
 let d=extractPageDates(ld({'@type':'Article',dateModified:'2025-01-02'}));
 assert.equal(d.published_date,null);assert.equal(d.modified_date,'2025-01-02');assert.equal(d.date_evidence.published,null);
 d=extractPageDates(ld({'@type':'Article',datePublished:'2024-01-02'}));
 assert.equal(d.published_date,'2024-01-02');assert.equal(d.modified_date,null);
 // Both dates in one @graph, and each independent of the order they appear in.
 d=extractPageDates(ld({'@graph':[{'@type':'WebPage',dateModified:'2025-06-01'},{'@type':'Article',datePublished:'2025-05-01'}]}));
 assert.deepEqual([d.published_date,d.modified_date],['2025-05-01','2025-06-01']);
 // dateCreated is not a publication date.
 assert.equal(extractPageDates(ld({'@type':'Article',dateCreated:'2020-01-01'})),null);
});
test('extractPageDates falls back across meta tags, the time element and Last-Modified independently',()=>{
 const page=load('<html><head><meta name="citation_publication_date" content="2023/04/05"><meta property="og:updated_time" content="2024-02-03"></head><body><article><time datetime="2001-01-01">old</time></article></body></html>');
 const d=extractPageDates(page,new Headers({'last-modified':'Wed, 01 Jan 2020 00:00:00 GMT'}));
 assert.equal(d.published_date,'2023-04-05');assert.equal(d.date_evidence.published.basis,'meta:citation_publication_date');
 assert.equal(d.modified_date,'2024-02-03');assert.equal(d.date_evidence.modified.basis,'meta:og:updated_time');
 const timeOnly=extractPageDates(load('<article>Published: <time datetime="2022-07-08">8 July 2022</time></article>'));
 assert.equal(timeOnly.date_evidence.published.basis,'html_time_element');assert.equal(timeOnly.modified_date,null);
 const headerOnly=extractPageDates(null,new Headers({'last-modified':'Wed, 01 Jan 2020 00:00:00 GMT'}));
 assert.deepEqual([headerOnly.published_date,headerOnly.modified_date,headerOnly.date_evidence.modified.basis],[null,'2020-01-01','http_last_modified']);
});
test('extractPageDates ignores future, malformed and oversized values and a generic "date" meta',()=>{
 const future=new Date(Date.now()+10*86400000).toISOString().slice(0,10);
 const page=load('<meta property="article:published_time" content="'+future+'"><meta name="date" content="2020-02-02"><meta property="article:modified_time" content="not a date"><meta name="last-modified" content="'+'9'.repeat(200)+'">');
 assert.equal(extractPageDates(page),null);
 assert.equal(extractPageDates(null,new Headers()),null);
 assert.equal(extractPageDates(load('<p>nothing</p>')),null);
});

test('D06: generic and event time elements are not publication dates',()=>{
 for(const html of [
  '<article><time datetime="2022-07-08">x</time></article>',
  '<main>Conference begins: <time datetime="2022-07-08">8 July</time></main>',
  '<article><p>Event date: <time datetime="2022-07-08">8 July</time></p></article>',
  '<main><time datetime="2022-07-08" itemprop="startDate">8 July</time></main>',
 ]) assert.equal(extractPageDates(load(html)),null,html);
});
test('D06: revised dates stay separate from publication and server timestamps',()=>{
 const d=extractPageDates(load('<main><p>Last revised <time datetime="2026-09-27">27 September 2026</time>.</p></main>'),new Headers({'last-modified':'Sun, 06 Dec 2026 00:00:00 GMT'}));
 assert.equal(d.published_date,null);assert.equal(d.modified_date,'2026-09-27');
 assert.equal(d.date_evidence.modified.basis,'html_time_element');
});
test('D06: separate adjacent publication and modification labels',()=>{
 const d=extractPageDates(load('<article>Published: <time datetime="2022-01-01">1 January</time> | Last updated: <time datetime="2024-03-01">1 March</time></article>'));
 assert.deepEqual([d.published_date,d.modified_date],['2022-01-01','2024-03-01']);
});
test('D06: semantic attributes and multilingual labels classify dates conservatively',()=>{
 for(const [label,expected] of [['Publié le','published'],['Dernière mise à jour','modified'],['تاريخ النشر','published'],['آخر تحديث','modified']]){
  const d=extractPageDates(load('<main><p>'+label+' <time datetime="2024-06-10">10</time></p></main>'));
  assert.equal(d.date_evidence[expected].date,'2024-06-10',label);
  assert.equal(d.date_evidence[expected==='published'?'modified':'published'],null,label);
 }
 const d=extractPageDates(load('<article><time itemprop="dateModified" datetime="2024-07-01">updated</time><time itemprop="datePublished" datetime="2024-01-01">published</time></article>'));
 assert.deepEqual([d.published_date,d.modified_date],['2024-01-01','2024-07-01']);
});

test('D06: embedded comment and widget update dates are not page modification dates',()=>{
 const page=load('<main><article><p>Page content.</p><section class="comments"><p>Last updated <time datetime="2025-06-01">1 June</time></p></section><aside>Last revised <time datetime="2025-05-01">1 May</time></aside><article>Updated <time datetime="2025-02-01">1 February</time></article></article></main>');
 assert.equal(extractPageDates(page),null);
});
test('D06: generic time elements do not exhaust the short original candidate budget',()=>{
 const generic='<time datetime="2024-01-01">Event</time>'.repeat(20);
 const d=extractPageDates(load('<main>'+generic+'<p>Publication: <time datetime="2024-04-05">5 April</time></p></main>'));
 assert.equal(d.published_date,'2024-04-05');
});
test('D06: full accessible date labels and common publication forms are recognized',()=>{
 const d=extractPageDates(load('<article><time aria-label="Published on 8 July 2022" datetime="2022-07-08">8 July 2022</time><time title="Last updated 27 September 2026" datetime="2026-09-27">27 September</time></article>'));
 assert.deepEqual([d.published_date,d.modified_date],['2022-07-08','2026-09-27']);
 for(const label of ['Published date:','Publication:']){
  const r=extractPageDates(load('<main>'+label+' <time datetime="2024-04-05">5 April</time></main>'));assert.equal(r.published_date,'2024-04-05');
 }
});
