// Argument checks at the MCP boundary, run before the SDK validates a call.
//
// Agents often send almost-right arguments. This layer fixes the harmless cases
// and reports each fix in `input_warnings`, and rejects the rest with an error
// that names the problem and gives a corrected call:
//  - known synonyms and camelCase names are renamed (max_results -> limit);
//  - unknown names are rejected with "did you mean" suggestions (never ignored);
//  - numbers given as strings are converted and out-of-range numbers capped;
//  - common forms of dates, time ranges, languages, booleans and enum values are
//    normalized ("2025/01/02", "past_week", "Arabic", "TRUE");
//  - a single value is wrapped when the tool expects a list;
//  - cross-field rules the JSON Schema cannot express are checked here.
// Everything is driven by the tool's own JSON Schema, so it stays in sync.
import {z} from 'zod';

const MAX_SUGGESTIONS=3;
const DATE_PATTERN='^\\d{4}-\\d{2}-\\d{2}$';
const TWO_LETTER_PATTERN='^[A-Za-z]{2}$';
const schemaCache=new WeakMap();
export function jsonSchemaFor(zodSchema){
 if(!zodSchema)return {type:'object',properties:{}};
 let json=schemaCache.get(zodSchema);
 if(!json){
  try{json=z.toJSONSchema(zodSchema,{io:'input',unrepresentable:'any'});}catch{json={type:'object',properties:{}};}
  schemaCache.set(zodSchema,json);
 }
 return json;
}

// Synonyms agents use for the same idea. A synonym is applied only when the tool
// has the target argument and does not itself define the synonym.
const SYNONYMS=Object.freeze({
 query:['q','search','search_query','query_text','question','keywords','keyword','term','terms','search_terms','text'],
 queries:['angles_list','query_list','search_queries','questions'],
 limit:['max_results','num_results','number_of_results','results','count','n','k','top_k','top_n','size','max','max_items','page_size','per_page','maxResults'],
 url:['link','href','uri','page_url','address','website','site_url'],
 urls:['links','url_list','pages','addresses'],
 id:['url','link','href','result_id','document_id','doc_id'],
 language:['lang','locale','hl','language_code'],
 time_range:['recency','freshness','period','time_period','timeframe','time_frame','within','date_range_preset'],
 start_date:['from','from_date','date_from','since','after','begin','begin_date','published_after'],
 end_date:['to','to_date','date_to','until','before','published_before'],
 start_year:['from_year','year_from','since_year','year_start'],
 end_year:['to_year','year_to','until_year','year_end'],
 include_domains:['domains','sites','site','only_domains','allowed_domains','domain'],
 exclude_domains:['blocked_domains','exclude_sites','block_domains','excluded_domains','blacklist'],
 max_chars:['max_length','char_limit','max_characters','length','characters'],
 max_chars_per_result:['snippet_length','excerpt_length','max_chars'],
 fresh:['no_cache','nocache','bypass_cache','refresh','force_refresh','skip_cache'],
 job_id:['job','research_id','session','research_job','id'],
 expected_revision:['revision','rev'],
 quote:['quotation','exact_quote','citation','sentence'],
 detail:['verbosity','response_format','format_detail'],
 delete:['remove','purge'],
 doi:['DOI','doi_id']
});
// Tool-specific renames, including moves between differently named arguments.
const TOOL_SYNONYMS=Object.freeze({
 deep_search:{queries:['query','q']},
 batch_read:{urls:['url','link']},
 brave_search:{count:['limit','max_results','num_results']},
 tavily_search:{max_results:['limit','count','num_results']},
 jina_rerank:{top_n:['limit','count'],documents:['docs','texts','passages']},
 tavily_research:{input:['query','question','task','prompt']},
 world_bank_indicator:{start_year:['start_date'],end_year:['end_date']},
 scholarly_search:{start_year:['start_date'],end_year:['end_date']},
 gdelt_news:{time_range:['recency','freshness','period']}
});
// Value transforms applied after a tool-specific rename.
const RENAME_VALUE=Object.freeze({
 'world_bank_indicator.start_year':yearOf,'world_bank_indicator.end_year':yearOf,
 'scholarly_search.start_year':yearOf,'scholarly_search.end_year':yearOf
});
function yearOf(v){const m=/^(\d{4})/.exec(String(v??''));return m?Number(m[1]):v;}

// Values: enum synonyms by the enum they belong to.
const TIME_WORDS={day:['d','1d','24h','today','daily','past_day','last_day','past_24h','past_24_hours','last_24_hours','pd'],week:['w','1w','7d','weekly','past_week','last_week','this_week','last_7_days','past_7_days','pw'],month:['m','1m','30d','31d','monthly','past_month','last_month','this_month','last_30_days','past_30_days','pm'],year:['y','1y','12m','365d','yearly','annual','past_year','last_year','this_year','last_12_months','past_12_months','py']};
const LANGUAGE_NAMES={en:['english','anglais','eng','en-us','en-gb','الإنجليزية','الانجليزية'],ar:['arabic','arabe','ara','العربية','عربي','ar-sa','ar-eg'],fr:['french','français','francais','fra','fre','الفرنسية','fr-fr','fr-ca'],de:['german','deutsch','deu','ger'],es:['spanish','español','espanol','spa'],zh:['chinese','中文','mandarin','zho','chi','zh-cn','zh-tw'],ja:['japanese','日本語','jpn'],ru:['russian','русский','rus'],tr:['turkish','türkçe','turkce','tur'],pt:['portuguese','português','portugues','por','pt-br'],it:['italian','italiano','ita'],ko:['korean','한국어','kor'],nl:['dutch','nederlands','nld'],id:['indonesian','bahasa indonesia','ind'],fa:['persian','farsi','فارسی','fas','per'],he:['hebrew','עברית','heb','iw']};
const BOOLEAN_WORDS={true:['true','yes','y','1','on'],false:['false','no','n','0','off']};
const wordKey=s=>String(s).normalize('NFKC').trim().toLowerCase().replace(/[\s-]+/g,'_');

const snake=s=>s.replace(/([a-z0-9])([A-Z])/g,'$1_$2').replace(/[-\s]+/g,'_').toLowerCase();
function editDistance(a,b){
 if(a===b)return 0;const m=a.length,n=b.length;if(!m||!n)return m||n;
 let prev=Array.from({length:n+1},(_,j)=>j);
 for(let i=1;i<=m;i++){const cur=[i];for(let j=1;j<=n;j++)cur[j]=Math.min(prev[j]+1,cur[j-1]+1,prev[j-1]+(a[i-1]===b[j-1]?0:1));prev=cur;}
 return prev[n];
}
// Closest names first; only reasonably close ones.
export function closestNames(name,candidates){
 const key=snake(String(name));
 return candidates.map(c=>{const d=editDistance(key,c),contains=c.includes(key)||key.includes(c);return {c,score:contains?Math.min(d,1):d};})
  .filter(x=>x.score<=Math.max(2,Math.floor(Math.max(key.length,x.c.length)/3)))
  .sort((a,b)=>a.score-b.score||a.c.localeCompare(b.c)).slice(0,MAX_SUGGESTIONS).map(x=>x.c);
}

const typeOf=v=>Array.isArray(v)?'array':v===null?'null':typeof v;
// Caller values echoed in problems and warnings are clipped, so an error never grows with the input.
const MAX_ECHO=80;
const shown=v=>{let j;try{j=JSON.stringify(v);}catch{j=undefined;}j=j===undefined?String(v):j;return j.length>MAX_ECHO?j.slice(0,MAX_ECHO-3)+'...':j;};
const describeExpected=s=>{
 if(!s||typeof s!=='object')return 'a valid value';
 if(s.enum)return 'one of '+s.enum.map(x=>JSON.stringify(x)).join(', ');
 if(s.anyOf)return s.anyOf.map(describeExpected).join(' or ');
 if(s.pattern===DATE_PATTERN)return 'a date YYYY-MM-DD, e.g. "2025-01-31"';
 if(s.format==='uri')return 'a full URL starting with https://';
 if(s.type==='integer'||s.type==='number')return (s.type==='integer'?'a whole number':'a number')+(s.minimum!=null||s.maximum!=null?' from '+(s.minimum??'-∞')+' to '+(s.maximum??'∞'):'');
 if(s.type==='array')return 'a list'+(s.maxItems!=null?' of at most '+s.maxItems+' items':'')+(s.items?' of '+describeExpected(s.items):'');
 if(s.type==='string')return 'text'+(s.maxLength!=null?' up to '+s.maxLength+' characters':'');
 if(s.type==='boolean')return 'true or false';
 if(s.type==='object')return 'an object';
 return 'a valid value';
};

function normalizeDate(raw){
 const s=String(raw).trim();
 let m=/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/.exec(s);
 if(m){const d=m[1]+'-'+m[2].padStart(2,'0')+'-'+m[3].padStart(2,'0');return Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d?d:null;}
 m=/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/.exec(s);// D/M/Y and M/D/Y are ambiguous unless one part is over 12
 if(m){const a=Number(m[1]),b=Number(m[2]);const [day,month]=a>12?[a,b]:b>12?[b,a]:[null,null];if(day==null)return null;return normalizeDate(m[3]+'-'+month+'-'+day);}
 const t=Date.parse(s);
 if(Number.isFinite(t)&&/[A-Za-z]{3,}/.test(s)&&/\d{4}/.test(s))return new Date(t).toISOString().slice(0,10);
 return null;
}

// Coerce one value toward its schema. Returns {value, note} or {problem}.
function coerce(value,schema,path,ctx){
 if(!schema||typeof schema!=='object'||value===undefined)return {value};
 if(schema.anyOf){
  for(const option of schema.anyOf){const r=coerce(value,option,path,{...ctx,dry:true});if(!r.problem&&matches(r.value,option))return coerce(value,option,path,ctx);}
  return {value};
 }
 const t=schema.type;
 if((t==='integer'||t==='number')){
  let v=value,changed=false;
  if(typeof v==='string'&&/^\s*-?\d+(?:\.\d+)?\s*$/.test(v)){v=Number(v);changed=true;}
  if(typeof v!=='number'||!Number.isFinite(v))return {problem:'expected '+describeExpected(schema)+', got '+shown(value)};
  if(t==='integer'&&!Number.isInteger(v)){v=Math.round(v);changed=true;}
  if(schema.minimum!=null&&v<schema.minimum){v=schema.minimum;changed=true;}
  if(schema.maximum!=null&&v>schema.maximum){v=schema.maximum;changed=true;}
  return changed?{value:v,note:path+': used '+v+' (from '+shown(value)+'; allowed '+describeExpected(schema).replace(/^a (whole )?number /,'')+')'}:{value:v};
 }
 if(t==='boolean'){
  if(typeof value==='boolean')return {value};
  const k=wordKey(value);
  for(const [b,words] of Object.entries(BOOLEAN_WORDS))if(words.includes(k))return {value:b==='true',note:path+': used '+b+' (from '+shown(value)+')'};
  return {problem:'expected true or false, got '+shown(value)};
 }
 if(t==='array'){
  let list=value,note;
  if(!Array.isArray(list)){
   if(list===null||typeof list==='object')return {problem:'expected '+describeExpected(schema)+', got '+typeOf(value)};
   list=[list];note=path+': wrapped the single value in a list';
  }
  const out=[],notes=note?[note]:[];
  for(let i=0;i<list.length;i++){const r=coerce(list[i],schema.items,path+'['+i+']',ctx);if(r.problem)return r;if(r.note)notes.push(r.note);if(r.nested)notes.push(...r.nested);out.push(r.value);}
  return {value:out,...(notes.length?{note:notes[0],nested:notes.slice(1)}:{})};
 }
 if(t==='object'){
  if(!value||typeof value!=='object'||Array.isArray(value))return {problem:'expected '+describeExpected(schema)+', got '+typeOf(value)};
  if(!schema.properties)return {value};
  const r=prepareObject(value,schema,path+'.',ctx);
  if(r.errors.length)return {problem:r.errors[0].problem,field:r.errors[0].field,nestedErrors:r.errors};
  return {value:r.args,...(r.warnings.length?{note:r.warnings[0],nested:r.warnings.slice(1)}:{})};
 }
 if(t==='string'){
  if(typeof value==='number'&&!schema.enum&&!schema.pattern)return {value:String(value),note:path+': used the number as text'};
  if(typeof value!=='string')return schema.enum?{problem:'expected '+describeExpected(schema)+', got '+shown(value)}:{value};
  if(schema.enum){
   if(schema.enum.includes(value))return {value};
   const k=wordKey(value);
   let hit=schema.enum.find(e=>wordKey(e)===k);
   if(!hit&&schema.enum.includes('week')&&schema.enum.includes('day'))hit=Object.entries(TIME_WORDS).find(([,w])=>w.includes(k))?.[0];
   if(!hit)hit=Object.entries(LANGUAGE_NAMES).find(([code,w])=>schema.enum.includes(code)&&(w.includes(k)||w.includes(value.trim().toLowerCase())||k.startsWith(code+'_')))?.[0];
   if(hit&&schema.enum.includes(hit))return {value:hit,note:path+': used '+JSON.stringify(hit)+' (from '+shown(value)+')'};
   return {problem:'expected '+describeExpected(schema)+', got '+shown(value)};
  }
  if(schema.pattern===DATE_PATTERN){
   if(new RegExp(DATE_PATTERN).test(value))return {value};
   const year=/^\s*(\d{4})\s*$/.exec(value);
   if(year){const d=ctx.endOfRange?year[1]+'-12-31':year[1]+'-01-01';return {value:d,note:path+': used '+d+' (from '+shown(value)+')'};}
   const d=normalizeDate(value);
   return d?{value:d,note:path+': used '+d+' (from '+shown(value)+')'}:{problem:'expected a date YYYY-MM-DD, e.g. "2025-01-31", got '+shown(value)};
  }
  if(schema.pattern===TWO_LETTER_PATTERN&&ctx.key==='language'){
   if(new RegExp(TWO_LETTER_PATTERN).test(value))return {value};
   const k=value.trim().toLowerCase(),code=Object.entries(LANGUAGE_NAMES).find(([c,w])=>w.includes(k)||w.includes(wordKey(value))||k.startsWith(c+'-')||k.startsWith(c+'_'))?.[0];
   return code?{value:code,note:path+': used '+JSON.stringify(code)+' (from '+shown(value)+')'}:{problem:'expected a 2-letter language code such as "en", "ar" or "fr", got '+shown(value)};
  }
  if(schema.format==='uri'){
   const v=value.trim();
   if(/^[a-z][a-z0-9+.-]*:\/\//i.test(v))return v===value?{value}:{value:v};
   if(/^\/\//.test(v))return {value:'https:'+v,note:path+': added https:'};
   if(/^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:[/?#].*)?$/i.test(v))return {value:'https://'+v,note:path+': added https:// to '+shown(value)};
   return {problem:'expected a full URL starting with https://, got '+shown(value)};
  }
  return {value};
 }
 return {value};
}
function matches(value,schema){
 const t=schema.type;
 if(!t)return true;
 if(t==='array')return Array.isArray(value);
 if(t==='object')return !!value&&typeof value==='object'&&!Array.isArray(value);
 if(t==='integer')return Number.isInteger(value);
 return typeOf(value)===t;
}

// Rename, check unknown names and coerce values for one object level.
function prepareObject(raw,schema,prefix,ctx){
 const props=schema.properties||{},names=Object.keys(props),closed=schema.additionalProperties===false||schema.additionalProperties===undefined;
 const args={},warnings=[],errors=[],used=new Set();
 const toolSyn=prefix===''?TOOL_SYNONYMS[ctx.tool]||{}:{};
 const targetFor=key=>{
  if(Object.hasOwn(props,key))return key;
  for(const [target,list] of Object.entries(toolSyn))if(list.includes(key)&&Object.hasOwn(props,target))return target;
  const s=snake(key);if(s!==key&&Object.hasOwn(props,s))return s;
  for(const [target,list] of Object.entries(SYNONYMS))if((list.includes(key)||list.includes(s))&&Object.hasOwn(props,target)&&!Object.hasOwn(props,key))return target;
  return null;
 };
 for(const [key,value] of Object.entries(raw)){
  if(value===undefined)continue;
  const target=targetFor(key);
  if(!target){
   if(!closed){args[key]=value;continue;}
   // Names longer than any real argument get no suggestions (edit distance is
   // quadratic) and are clipped in the error.
   const longKey=key.length>64;
   const near=longKey?[]:closestNames(key,names);
   // A misspelt synonym ("max_reslts") points to the argument the synonym means.
   if(!near.length&&!longKey)for(const [t,list] of [...Object.entries(toolSyn),...Object.entries(SYNONYMS)])if(Object.hasOwn(props,t)&&!near.includes(t)&&closestNames(snake(key),list.filter(x=>x.length>3)).length)near.push(t);
   near.splice(MAX_SUGGESTIONS);
   errors.push({field:prefix+(longKey?key.slice(0,61)+'...':key),problem:'unknown argument'+(near.length?'; did you mean '+near.map(n=>JSON.stringify(n)).join(' or ')+'?':''),...(near.length?{did_you_mean:near}:{})});
   continue;
  }
  if(target!==key){
   if(Object.hasOwn(raw,target)&&raw[target]!==undefined){warnings.push(prefix+key+': ignored because '+target+' was also given');continue;}
   if(used.has(target)){warnings.push(prefix+key+': ignored because another name for '+target+' was given');continue;}
   warnings.push(prefix+key+': renamed to '+target);
  }
  used.add(target);
  let v=value;
  const transform=prefix===''?RENAME_VALUE[ctx.tool+'.'+target]:null;
  if(transform&&target!==key)v=transform(v);
  const r=coerce(v,props[target],prefix+target,{...ctx,key:target,endOfRange:/^end_|_to$|^to$/.test(target)});
  if(r.problem){if(r.nestedErrors)errors.push(...r.nestedErrors);else errors.push({field:prefix+target,problem:r.problem,expected:describeExpected(props[target])});continue;}
  if(r.note)warnings.push(r.note);if(r.nested)warnings.push(...r.nested);
  args[target]=r.value;
 }
 // Required arguments that are still missing (defaults are filled in later by the schema).
 // A typo with exactly one suggestion for the missing name is reported once, as the typo.
 for(const name of schema.required||[])if(!Object.hasOwn(args,name)&&!errors.some(e=>e.field===prefix+name||e.did_you_mean?.length===1&&e.did_you_mean[0]===name))errors.push({field:prefix+name,problem:'required argument is missing',expected:describeExpected(props[name])});
 return {args,warnings,errors};
}

// Rules the JSON Schema cannot express.
const ONE_OF=Object.freeze({crossref_verify:[['doi','query']],search_and_verify:[['query','queries']],verify_passages:[['query','quote']]});
const NOT_BOTH=Object.freeze({archive_search:[['collection','collections']]});
// When both are given, the first wins and the second is dropped with a warning.
const PREFER=Object.freeze({gdelt_news:[['timespan','time_range']]});
function crossFieldErrors(tool,args,warnings){
 const errors=[];
 for(const [kept,dropped] of PREFER[tool]||[])if(args[kept]!==undefined&&args[dropped]!==undefined){warnings.push(dropped+': ignored because '+kept+' was also given');delete args[dropped];}
 // search_and_verify with both: the single query becomes the first angle instead of being ignored.
 if(tool==='search_and_verify'&&args.query!==undefined&&Array.isArray(args.queries)){
  const merged=[...new Set([String(args.query).trim(),...args.queries.map(q=>String(q).trim())].filter(Boolean))].slice(0,4);
  warnings.push('query: merged into queries as the first angle');args.queries=merged;delete args.query;
 }
 for(const group of ONE_OF[tool]||[])if(!group.some(k=>args[k]!==undefined))errors.push({field:group.join(' | '),problem:'give '+group.join(' or ')});
 for(const [a,b] of NOT_BOTH[tool]||[])if(args[a]!==undefined&&args[b]!==undefined)errors.push({field:a+' | '+b,problem:'give '+a+' or '+b+', not both'});
 return errors;
}

// Main entry: returns {args, warnings} or {error}. `error` matches the structured
// INVALID_ARGUMENT result produced by errors.js.
export function prepareArguments(tool,schema,raw){
 // A plain JSON Schema is used as is; a zod schema is converted (zod objects also have .type).
 const json=schema&&!schema._zod&&schema.properties?schema:jsonSchemaFor(schema);
 if(raw!=null&&(typeof raw!=='object'||Array.isArray(raw)))return {error:{fields:[{field:'(arguments)',problem:'arguments must be an object of named values'}],accepted:Object.keys(json.properties||{}),suggested_arguments:{}}};
 const r=prepareObject(raw||{},json,'',{tool});
 const cross=r.errors.length?[]:crossFieldErrors(tool,r.args,r.warnings);
 const errors=[...r.errors,...cross];
 if(errors.length){
  // A corrected call: renamed and coerced values kept, unknown names replaced by the closest match when there is exactly one.
  const suggested={...r.args};
  for(const e of r.errors)if(e.did_you_mean?.length===1&&!e.field.includes('.')){const original=e.field;if(Object.hasOwn(raw||{},original)&&!Object.hasOwn(suggested,e.did_you_mean[0])){const c=coerce(raw[original],json.properties[e.did_you_mean[0]],e.did_you_mean[0],{tool,key:e.did_you_mean[0]});if(!c.problem)suggested[e.did_you_mean[0]]=c.value;}}
  return {error:{fields:errors,accepted:Object.keys(json.properties||{}),suggested_arguments:suggested,required:json.required||[]},warnings:r.warnings};
 }
 return {args:r.args,warnings:r.warnings};
}

// Convert zod issues (schema checks this layer does not repeat, such as string
// length and patterns) into the same field list.
export function issuesToFields(issues,json){
 return (issues||[]).slice(0,10).map(i=>{
  const field=(i.path||[]).join('.')||'(arguments)',top=json?.properties?.[i.path?.[0]];
  const problem=i.code==='too_big'&&i.origin==='string'?'text is too long (maximum '+i.maximum+' characters)':i.code==='too_small'&&i.origin==='string'?'text is empty or too short':i.code==='too_big'&&i.origin==='array'?'too many items (maximum '+i.maximum+')':i.code==='too_small'&&i.origin==='array'?'too few items (minimum '+i.minimum+')':i.code==='invalid_format'&&i.format==='regex'?'has the wrong format':i.code==='unrecognized_keys'?'unknown argument(s): '+(i.keys||[]).join(', '):String(i.message||'invalid value').replace(/^Invalid input: /,'');
  return {field,problem,...(top&&(i.path||[]).length===1?{expected:describeExpected(top)}:{})};
 });
}
