// Live provider contract checks. Skipped unless LIVE_PROVIDERS=1, so `npm test`
// never touches the network. Run by .github/workflows/live-providers.yml
// (manual or weekly) to catch upstream API changes that mocked tests cannot see.
// Each check makes one small request; keyed providers are skipped without keys.
import test from 'node:test';
import assert from 'node:assert/strict';
import {sourceSearch} from '../../src/providers/open-sources.js';
import {crossrefVerify,youSearch} from '../../src/providers/specialized.js';
import {federalRegister,worldBank} from '../../src/providers/official.js';
import {jinaSearch} from '../../src/providers/jina.js';
import {tavilySearch} from '../../src/tavily/client.js';
import {fetchPage} from '../../src/search.js';

const live=process.env.LIVE_PROVIDERS==='1';
const env={CONTACT_EMAIL:process.env.CONTACT_EMAIL,OPENALEX_API_KEY:process.env.OPENALEX_API_KEY,STACKEXCHANGE_KEY:process.env.STACKEXCHANGE_KEY,JINA_API_KEY:process.env.JINA_API_KEY,TAVILY_API_KEY:process.env.TAVILY_API_KEY,TAVILY_ENABLED:'1'};
const opts=(needs)=>({skip:!live?'set LIVE_PROVIDERS=1 to run live provider checks':needs&&!env[needs]?needs+' is not configured':false,timeout:30000});
const publicUrl=u=>{const x=new URL(u);assert.ok(['http:','https:'].includes(x.protocol),u);return x.href;};
function rows(result,{min=1,dated=false}={}){
 assert.ok(Array.isArray(result?.results),'results array');
 assert.ok(result.results.length>=min,'at least '+min+' result(s)');
 for(const r of result.results){publicUrl(r.url);assert.equal(typeof r.title,'string');if(dated)assert.match(String(r.published_date||''),/^\d{4}-\d{2}-\d{2}$/);}
 return result.results;
}

test('OpenAlex works search',opts(),async()=>{rows(await sourceSearch(env,{source:'openalex',query:'transformer attention',limit:2}),{dated:true});});
test('arXiv through OpenAlex',opts(),async()=>{const r=rows(await sourceSearch(env,{source:'arxiv',query:'attention is all you need',limit:2}));assert.ok(r.some(x=>/arxiv\.org/.test(x.url)));});
test('Wikipedia (ar, en, fr) page search',opts(),async()=>{for(const [language,query] of [['ar','الذكاء الاصطناعي'],['en','artificial intelligence'],['fr','intelligence artificielle']]){const r=rows(await sourceSearch(env,{source:'wikipedia',query,language,limit:1}));assert.match(r[0].url,new RegExp('^https://'+language+'\\.wikipedia\\.org/wiki/'));}});
test('Wikidata entity search',opts(),async()=>{const r=rows(await sourceSearch(env,{source:'wikidata',query:'Riyadh',limit:2}));assert.match(r[0].metadata.entity_id,/^Q\d+$/);});
test('SEC EDGAR full-text search',opts('CONTACT_EMAIL'),async()=>{const r=rows(await sourceSearch(env,{source:'sec_edgar',query:'"artificial intelligence"',forms:['10-K'],limit:2}),{dated:true});assert.match(r[0].url,/^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\//);});
test('Hacker News search',opts(),async()=>{rows(await sourceSearch(env,{source:'hackernews',query:'cloudflare workers',limit:2}),{dated:true});});
test('Stack Exchange search',opts(),async()=>{rows(await sourceSearch(env,{source:'stackexchange',query:'durable objects',limit:2}));});
test('OSV advisory and package queries',opts(),async()=>{
 const id=rows(await sourceSearch(env,{source:'osv',query:'CVE-2021-44228'}));assert.equal(id[0].metadata.id,'CVE-2021-44228');
 rows(await sourceSearch(env,{source:'osv',package:'lodash',ecosystem:'npm',version:'4.17.15',limit:2}));
});
test('Crossref DOI metadata',opts(),async()=>{const r=await crossrefVerify(env,{doi:'10.1038/nature14539'});assert.ok(Array.isArray(r.results)&&r.results.length>=1);});
test('Federal Register documents',opts(),async()=>{rows(await federalRegister(env,{query:'artificial intelligence',limit:2}));});
test('World Bank indicator series',opts(),async()=>{const r=await worldBank(env,{country:'SAU',indicator:'NY.GDP.MKTP.CD',start_year:2020,end_year:2022});assert.ok(r.results.length>=1);});
test('YOU.COM keyless search',opts(),async()=>{const r=await youSearch(env,{query:'cloudflare workers',limit:3});assert.ok(Array.isArray(r.results));});
test('Direct page extraction with page dates',opts(),async()=>{const p=await fetchPage(env,{url:'https://www.rfc-editor.org/rfc/rfc9110.html',max_chars:2000});assert.ok(p.content.length>100);});
test('Jina search',opts('JINA_API_KEY'),async()=>{rows(await jinaSearch(env,{query:'cloudflare workers durable objects',limit:2}));});
test('Tavily search',opts('TAVILY_API_KEY'),async()=>{rows(await tavilySearch(env,{query:'cloudflare workers durable objects',max_results:3,search_depth:'basic'}));});
