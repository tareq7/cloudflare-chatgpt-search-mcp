// D15: extraction and evidence-metadata audit. Offline fixtures only: fetch is stubbed and
// PDFs are built in memory. Each area keeps its passing tests as regression/mutation coverage.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fetchPage} from '../src/search.js';
import {extractPdfBytes,pagesForSpan} from '../src/research/pdf-pages.js';
import {dedupeContent} from '../src/core/evidence-analysis.js';
import {makePdf} from './fixtures/make-pdf.mjs';

async function page(html,{headers={},...options}={}){
 const old=globalThis.fetch;
 globalThis.fetch=async()=>new Response(html,{headers:{'content-type':'text/html; charset=utf-8',...headers}});
 try{return await fetchPage({},{url:'https://example.com/article',max_chars:50000},options);}finally{globalThis.fetch=old;}
}
const body='<body><main><p>The reported body text of this fixture page.</p></main></body>';

// 1. PDF page attribution and complex layouts.
test('PDF: column-major two-column text stays on separate lines on its physical page',async()=>{
 const r=await extractPdfBytes(makePdf([[{text:'Left one',x:72,y:700},{text:'Left two',x:72,y:686},{text:'Right one',x:320,y:700},{text:'Right two',x:320,y:686}]]));
 assert.equal(r.content,'Left one\nLeft two\nRight one\nRight two');
 assert.deepEqual(r.page_map,[{page:1,start:0,end:r.content.length}]);
});
test('PDF: repeated headers/footers belong to their own physical page and printed labels never renumber',async()=>{
 const pdf=makePdf([[{text:'ACME Annual Report',x:72,y:760},{text:'Revenue rose to 12 million.',x:72,y:700},{text:'Page 7 of 9',x:300,y:40}],
  [{text:'ACME Annual Report',x:72,y:760},{text:'Costs fell to 3 million.',x:72,y:700},{text:'Page 8 of 9',x:300,y:40}]]);
 const r=await extractPdfBytes(pdf);
 const second=r.content.lastIndexOf('ACME Annual Report'),label=r.content.indexOf('Page 8 of 9');
 assert.equal(pagesForSpan(r.page_map,0,18).page_start,1);
 assert.deepEqual(pagesForSpan(r.page_map,second,second+18),{page_start:2,page_end:2,cross_page:false,page_basis:'physical_pdf_page_index'});
 assert.equal(pagesForSpan(r.page_map,label,label+11).page_start,2);
});
test('PDF: page-break hyphenation is never joined across pages; a spanning range reports cross_page',async()=>{
 const r=await extractPdfBytes(makePdf([[{text:'the conven-',x:72,y:700}],[{text:'tion was held',x:72,y:700}]]));
 assert.ok(!r.content.includes('convention'));
 const start=r.content.indexOf('conven-'),end=r.content.indexOf('tion was')+4;
 assert.deepEqual(pagesForSpan(r.page_map,start,end),{page_start:1,page_end:2,cross_page:true,page_basis:'physical_pdf_page_index'});
 // Within one page a line-end hyphen is kept as written, not silently dehyphenated.
 const line=await extractPdfBytes(makePdf([[{text:'well-',x:72,y:700},{text:'known',x:72,y:686}]]));
 assert.equal(line.content,'well-\nknown');
});
test('PDF: page map offsets are consistent with content, and the separator is no page',async()=>{
 const r=await extractPdfBytes(makePdf(['alpha \f beta','page two text','page three']));
 assert.equal(r.page_map.length,3);
 for(const [i,p] of r.page_map.entries()){
  const slice=r.content.slice(p.start,p.end);
  assert.ok(slice.length&&!slice.includes('\f'),'page text has no form feed');
  assert.equal(slice,slice.trim());
  if(i)assert.ok(r.content.slice(r.page_map[i-1].end,p.start).includes('\f'),'pages are separated by the page marker');
 }
 assert.deepEqual(pagesForSpan(r.page_map,r.page_map[0].end,r.page_map[1].start),{});
});
test('PDF mutation: split runs keep numbers and negations intact',async()=>{
 const joined=await extractPdfBytes(makePdf([[{text:'Revenue 1,2',x:72,y:700},{text:'34.5 million',x:138,y:700}]]));
 assert.equal(joined.content,'Revenue 1,234.5 million');
 const gapped=await extractPdfBytes(makePdf([[{text:'Revenue 12',x:72,y:700},{text:'345 units',x:200,y:700}]]));
 assert.equal(gapped.content,'Revenue 12 345 units');
 const text=await extractPdfBytes(makePdf(['Change: -5.25% and (1,234) and 0.5; it did not rise and never will.']));
 assert.equal(text.content,'Change: -5.25% and (1,234) and 0.5; it did not rise and never will.');
});

// 2. Multilingual boilerplate and Unicode.
test('HTML: nav/header/footer boilerplate is removed in Arabic, German, French and CJK pages',async()=>{
 const cases=[
  ['ar','<nav>الرئيسية | الأخبار</nav><header>القائمة</header><main><p>النص الرئيسي هنا</p></main><footer>جميع الحقوق محفوظة</footer>','النص الرئيسي هنا',/الرئيسية \||القائمة|الحقوق/],
  ['de','<nav>Startseite</nav><main><p>Der Haupttext.</p></main><footer>Impressum Datenschutz</footer>','Der Haupttext.',/Startseite|Impressum/],
  ['fr','<header>Accueil</header><div role="navigation">Menu</div><p>Le texte principal.</p><footer>Mentions légales</footer>','Le texte principal.',/Accueil|Menu|Mentions/],
  ['zh-Hans','<header>首页</header><main><p>收入增长了１２％。</p></main><aside>相关文章</aside>','收入增长了１２％。',/首页|相关文章/],
 ];
 for(const [lang,inner,expected,boiler] of cases){
  const p=await page('<html lang="'+lang+'" dir="'+(lang==='ar'?'rtl':'ltr')+'"><body>'+inner+'</body></html>');
  assert.equal(p.content,expected,lang);assert.doesNotMatch(p.content,boiler,lang);assert.equal(p.metadata.language,lang);
 }
});
test('HTML: cookie-consent banners are removed without a <main> element, in any language',async()=>{
 const cases=[
  ['ar','<div id="onetrust-banner-sdk"><p>نستخدم ملفات تعريف الارتباط</p><button>قبول الكل</button></div><p>النص الرئيسي هنا ١٬٢٣٤</p>','النص الرئيسي هنا ١٬٢٣٤'],
  ['fr','<div role="dialog" aria-label="Consentement aux cookies"><p>Nous utilisons des cookies</p><button>Tout accepter</button></div><p>Contenu principal</p>','Contenu principal'],
  ['de','<div id="CybotCookiebotDialog"><p>Diese Webseite verwendet Cookies</p></div><p>Der Haupttext.</p>','Der Haupttext.'],
  ['ja','<div class="cookie-banner"><p>クッキーを使用しています</p></div><p>本文です。</p>','本文です。'],
 ];
 for(const [lang,inner,expected] of cases)assert.equal((await page('<html lang="'+lang+'"><body>'+inner+'</body></html>')).content,expected,lang);
});
test('HTML: a page about cookies keeps its content (consent stripping is not a keyword filter)',async()=>{
 const p=await page('<html><body><section class="cookie-policy"><h2>Cookie policy</h2><p>We use 3 cookies and never sell data.</p></section><div id="cookie-consent-details"><p>Consent is not required for essential cookies.</p></div></body></html>');
 for(const kept of ['Cookie policy','We use 3 cookies and never sell data.','Consent is not required for essential cookies.'])assert.ok(p.content.includes(kept),kept);
 const main=await page('<html><body><main><div class="cookie-banner"><h1>Title</h1><p>Main article text.</p></div></main></body></html>');
 assert.equal(main.content,'Title\nMain article text.','a container holding the article is never removed');
 const marked=await page('<html class="cookie-consent"><body class="cookie-banner"><p>Body text stays.</p></body></html>');
 assert.equal(marked.content,'Body text stays.','a consent-like class on <html> or <body> never removes the page');
});
test('HTML mutation: Unicode spacing, invisible and combining characters are preserved verbatim',async()=>{
 const p=await page('<html><body><main><p>Price&nbsp;10&nbsp;000&nbsp;€, &minus;5&#8239;%, Pro​tected, café, don&rsquo;t, isn\'t, ١٢٣٫٤٥, ۱۲۳, 1,234.56, 1.234,56</p></main></body></html>');
 assert.equal(p.content,'Price 10 000 €, −5 %, Pro​tected, café, don’t, isn\'t, ١٢٣٫٤٥, ۱۲۳, 1,234.56, 1.234,56');
});

// 3. Date/version provenance.
test('dates: conflicting published dates keep the existing choice, name its source and record the alternative',async()=>{
 const p=await page('<html><head><meta property="article:published_time" content="2024-01-10"><meta property="article:modified_time" content="2024-03-01"><script type="application/ld+json">{"@type":"Article","datePublished":"2023-06-01","dateModified":"2024-02-01"}</script></head>'+body+'</html>');
 assert.equal(p.published_date,'2024-01-10');
 assert.deepEqual(p.date_evidence.published,{date:'2024-01-10',basis:'meta:article:published_time'});
 assert.deepEqual(p.date_evidence.modified,{date:'2024-02-01',basis:'json_ld'});
 assert.deepEqual(p.date_evidence.conflicts,[{field:'published',date:'2023-06-01',basis:'json_ld'},{field:'modified',date:'2024-03-01',basis:'meta:article:modified_time'}]);
 // The metadata projection never contradicts the top-level dates.
 assert.equal(p.metadata.published_date,p.published_date);assert.equal(p.metadata.modified_date,p.modified_date);
});
test('dates: two meta tags or a labelled <time> that disagree are recorded as conflicts',async()=>{
 const meta=await page('<html><head><meta property="article:published_time" content="2021-02-02"><meta itemprop="datePublished" content="2021-01-01"></head>'+body+'</html>');
 assert.equal(meta.published_date,'2021-02-02');
 assert.deepEqual(meta.date_evidence.conflicts,[{field:'published',date:'2021-01-01',basis:'meta:datePublished'}]);
 const time=await page('<html><head><meta property="og:updated_time" content="2024-04-04"></head><body><main><p>Last updated: <time datetime="2024-05-06">May 6</time></p></main></body></html>');
 assert.deepEqual(time.date_evidence.modified,{date:'2024-04-04',basis:'meta:og:updated_time'});
 assert.deepEqual(time.date_evidence.conflicts,[{field:'modified',date:'2024-05-06',basis:'html_time_element'}]);
});
test('dates: agreeing sources, server Last-Modified and version strings add no conflict or invented date',async()=>{
 const agree=await page('<html><head><meta property="article:published_time" content="2024-01-10T08:00:00Z"><script type="application/ld+json">{"datePublished":"2024-01-10","version":"2.1"}</script></head>'+body+'</html>',{headers:{'last-modified':'Wed, 21 Oct 2025 07:28:00 GMT'}});
 assert.equal(agree.published_date,'2024-01-10');assert.equal('conflicts' in agree.date_evidence,false);
 assert.equal(agree.modified_date,'2025-10-21');assert.equal(agree.date_evidence.modified.basis,'http_last_modified');
 const meta=await page('<html><head><meta property="og:updated_time" content="2024-04-04"></head>'+body+'</html>',{headers:{'last-modified':'Wed, 21 Oct 2025 07:28:00 GMT'}});
 assert.equal(meta.modified_date,'2024-04-04');assert.equal('conflicts' in meta.date_evidence,false,'a server header is not a page-declared conflict');
 const version=await page('<html><body><main><p>Version 2.1</p><p>Last updated 2024 by the team. Released 3 May.</p></main></body></html>');
 assert.equal(version.published_date,undefined);assert.equal(version.modified_date,undefined);assert.equal(version.date_evidence,undefined);
 assert.equal(version.content,'Version 2.1\nLast updated 2024 by the team. Released 3 May.');
});
test('dates: Arabic and French labels classify <time>, each value with its own basis',async()=>{
 const p=await page('<html lang="ar"><body><main><p>تاريخ النشر: <time datetime="2024-01-02">٢ يناير</time></p><p>آخر تحديث: <time datetime="2024-02-03">٣ فبراير</time></p></main></body></html>');
 assert.deepEqual(p.date_evidence.published,{date:'2024-01-02',basis:'html_time_element'});
 assert.deepEqual(p.date_evidence.modified,{date:'2024-02-03',basis:'html_time_element'});
 const fr=await page('<html lang="fr"><body><main><p>Publié le <time datetime="2023-09-09">9 sept.</time></p></main></body></html>');
 assert.equal(fr.published_date,'2023-09-09');
});

// 4. Element boundaries.
test('HTML boundaries: adjacent cells, breaks, rules and block elements never join without whitespace',async()=>{
 const p=await page('<html><body><main><table><tr><th>Metric</th><th>Value</th></tr><tr><td>Revenue</td><td>12</td><td>345</td></tr></table><p>Line one<br>Line two<br/>Line three</p><div>above<hr>below</div><dl><dt>Term</dt><dd>Definition</dd></dl><h5>Fifth</h5><h6>Sixth</h6><figure><figcaption>Caption</figcaption></figure><article>Part one</article><article>Part two</article><p>Inline <b>bold</b><i>italic</i> stays inline.</p></main></body></html>');
 assert.equal(p.content,'Metric Value\nRevenue 12 345\nLine one\nLine two\nLine three\nabove\nbelow\nTerm\nDefinition\nFifth\nSixth\nCaption\nPart one\nPart two\nInline bolditalic stays inline.');
 for(const joined of ['Revenue12','12345','oneLine','abovebelow','TermDefinition','FifthSixth','onePart'])assert.ok(!p.content.includes(joined),joined);
});
test('HTML boundaries: table rows and cells keep their boundaries with includeTables',async()=>{
 const p=await page('<html><body><main><table><tr><td>Latency</td><td>18 ms</td></tr><tr><td>Users</td><td>10<br>000</td></tr></table></main></body></html>',{includeTables:true});
 assert.equal(p.content,'Latency | 18 ms\nUsers | 10\n000');
 assert.deepEqual(p.table_rows.map(r=>r.cells),[['Latency','18 ms'],['Users','10 000']]);
});

// 5. Changed numbers and negation.
test('HTML mutation: superscript or subscript digits never fuse into the preceding number',async()=>{
 const p=await page('<html><body><main><p>Revenue was 45<sup>1</sup> million; 10<sup>6</sup> cells; H<sub>2</sub>O; x<sup>2</sup>; rose 12%<sup>[3]</sup>; CO<sub>2</sub> fell 4<sub>2</sub>.</p></main></body></html>');
 assert.equal(p.content,'Revenue was 45 1 million; 10 6 cells; H2O; x2; rose 12%[3]; CO2 fell 4 2.');
 for(const altered of ['451','106 cells','42.'])assert.ok(!p.content.includes(altered),altered);
});
test('HTML mutation: negations and signed, grouped, decimal and Arabic-Indic numbers pass through extraction',async()=>{
 const sentence='Sales did not rise; they never will. No growth: −0.5% (–1,234.50), ٪١٢٫٥ and ۴۵ units. It isn’t, wasn\'t, cannot. ليس ١٬٠٠٠';
 const p=await page('<html><body><main><p>'+sentence+'</p></main></body></html>');
 assert.equal(p.content,sentence);
 const removed=await page('<html><body><main><p>'+sentence.replace('did not rise','did rise')+'</p></main></body></html>');
 assert.notEqual(removed.content,p.content,'a removed negation is visible in extraction');
});
test('evidence mirrors: bodies differing only by a negation are never merged into one family',()=>{
 const words='alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega'.split(' ');
 const filler=Array.from({length:150},(_,i)=>words[i%24]+words[Math.floor(i/24)%24]);
 const body=word=>filler.join(' ')+' The device '+word+' be used outdoors. '+[...filler].reverse().join(' ');
 const pair=(a,b)=>dedupeContent([{url:'https://a.example/x',content:body(a)},{url:'https://b.example/y',content:body(b)}]);
 // Control: a non-sensitive one-word change is still a near-identical mirror, so the fixture can detect a merge.
 assert.equal(pair('should','could').length,1);assert.equal(pair('should','could')[0].duplicate_method,'near_identical_body');
 for(const [negated,plain] of [['cannot','can'],['nobody','somebody'],['none','some'],['nothing','something'],['neither','either'],['nor','and'],
  ['not','also'],['never','ever'],["isn't",'is'],['aucun','un'],['rien','tout'],['nicht','auch'],['kein','ein'],['niemals','immer'],
  ['ولا','و'],['فلن','فسوف'],['ليست','هي'],['بدون','مع']])
  assert.equal(pair(negated,plain).length,2,negated+' vs '+plain);
 for(const [a,b] of [['-5','5'],['5','6'],['1,234','1.234'],['12%','12']])assert.equal(pair(a,b).length,2,a+' vs '+b);
 // Same value in another digit script is the same normalized body (an exact mirror).
 assert.equal(pair('١٢','12')[0].duplicate_method,'exact_normalized_body');
});

// Bounded time for the HTML hot path on a large page.
test('HTML extraction of a 1-2 MB page stays bounded',async()=>{
 const row='<tr><td>Item</td><td>1<sup>2</sup></td><td>3<br>4</td></tr>',para='<p>Paragraph with <b>bold</b> text and 10<sup>3</sup> cells<br>next line.</p><div class="x"><dl><dt>a</dt><dd>b</dd></dl></div>';
 const html='<html><body><div id="onetrust-banner-sdk"><p>cookies</p></div><table>'+row.repeat(8000)+'</table>'+para.repeat(8000)+'</body></html>';
 assert.ok(html.length>1_000_000&&html.length<2_000_000,String(html.length));
 const started=performance.now();const p=await page(html,{includeTables:true});const ms=performance.now()-started;
 assert.ok(p.content.startsWith('Item | 1 2 | 3\n4'));
 assert.equal(p.truncated,true);assert.equal(p.content.length,50000);assert.ok(p.content.includes('Item | 1 2 | 3\n4\nItem | 1 2 | 3\n4'));
 assert.ok(ms<8000,'took '+ms.toFixed(0)+' ms');
});

test('HTML: protect consent-named main content but remove consent banners with their own heading',async()=>{
 for(const tag of ['article','main','div role="main"']){
  const name=tag.split(' ')[0];
  const p=await page('<body><'+tag+' class="cookie-notice">Actual evidence.</'+name+'></body>');
  assert.equal(p.content,'Actual evidence.');
 }
 const p=await page('<body><div class="cookie-banner"><h1>Consent heading</h1>Cookie preferences</div><p>Actual evidence.</p></body>');
 assert.equal(p.content,'Actual evidence.');
});
test('HTML: entry and exit boundaries prevent joining numbers, figure text and wrapped footnotes',async()=>{
 const p=await page('<body><main>123<div>45</div>67<figure>Figure one</figure><figure>Figure two</figure><p>45<sup><span></span><!--x-->1</sup></p></main></body>');
 assert.deepEqual(p.content.split(/\s+/),['123','45','67','Figure','one','Figure','two','45','1']);
});
test('dates: repeated metadata, JSON-LD and time declarations remain visible beyond eight conflicts',async()=>{
 const tags=Array.from({length:12},(_,i)=>'<meta property="article:published_time" content="2024-01-'+String(i+1).padStart(2,'0')+'">').join('');
 const p=await page('<html><head>'+tags+'<script type="application/ld+json">'+JSON.stringify([ {datePublished:'2024-02-01'}, {datePublished:'2024-02-02'} ])+'</script></head><body><main>Evidence.<time itemprop="dateModified" datetime="2024-03-01"></time><time itemprop="dateModified" datetime="2024-03-02"></time></main></body></html>');
 assert.equal(p.date_evidence.conflicts.length,14);
 assert.ok(p.date_evidence.conflicts.some(c=>c.date==='2024-03-02'));
 assert.ok(p.date_evidence.conflicts.some(c=>c.date==='2024-02-02'));
});
