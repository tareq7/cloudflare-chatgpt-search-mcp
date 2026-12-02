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
 const timeOnly=extractPageDates(load('<article><time datetime="2022-07-08">x</time></article>'));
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

