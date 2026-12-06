import { load } from "cheerio";
import { httpText, publicUrl, failure } from "./core/http.js";
import { utcDay } from "./core/search-quality.js";
import { extractPageDates } from "./core/page-dates.js";
import { assertNotChallenge, challengeFromMarkup } from "./providers/challenge-pages.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:134.0) Gecko/20100101 Firefox/134.0";
const PDF_DISPOSITION = /\bfilename\*?=(?:UTF-8''|")?[^;"\r\n]*\.pdf(?:["';\s]|$)/i;
const DOI_RE = /\b(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)\b/;

function isPdfResponse(headers) {
  const type = (headers.get("content-type") || "").toLowerCase();
  if (type.includes("application/pdf")) return true;
  if (/(?:octet-stream|binary|download|^$)/.test(type) && PDF_DISPOSITION.test(headers.get("content-disposition") || "")) return true;
  return false;
}

function validPastOrToday(raw) {
  const day = utcDay(raw);
  if (!day) return null;
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  return day <= tomorrow ? day : null;
}

function extractHtmlMetadata($, pageUrl) {
  const meta = {};
  const metaContent = selectors => {
    for (const sel of selectors) {
      const val = $(sel).first().attr("content")?.trim();
      if (val) return val;
    }
    return "";
  };
  const canonicalRaw = $('link[rel="canonical"]').first().attr("href")?.trim();
  if (canonicalRaw) {
    try { meta.canonical_url = publicUrl(new URL(canonicalRaw, pageUrl).href); } catch {}
  }
  const lang = ($("html").first().attr("lang") || metaContent(['meta[http-equiv="content-language"]'])).trim().slice(0, 24);
  if (/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(lang)) meta.language = lang;

  const description = metaContent(['meta[name="description"]', 'meta[property="og:description"]', 'meta[name="twitter:description"]']).replace(/\s+/g, " ").trim().slice(0, 400);
  if (description) meta.description = description;

  const authors = [];
  const addAuthor = name => {
    const clean = String(name || "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (clean && authors.length < 3 && !authors.includes(clean)) authors.push(clean);
  };
  for (const sel of ['meta[name="author"]', 'meta[name="citation_author"]', 'meta[property="article:author"]']) {
    $(sel).slice(0, 3).each((_, el) => addAuthor($(el).attr("content")));
  }

  let pubRaw = metaContent([
    'meta[property="article:published_time"]',
    'meta[name="citation_publication_date"]',
    'meta[name="citation_online_date"]',
    'meta[name="pubdate"]',
    'meta[name="DC.date.issued"]',
    'meta[name="dcterms.issued"]',
    'meta[name="publish-date"]',
  ]);
  let modRaw = metaContent([
    'meta[property="article:modified_time"]',
    'meta[property="og:updated_time"]',
    'meta[name="last-modified"]',
  ]);
  let doiRaw = metaContent(['meta[name="citation_doi"]', 'meta[name="DC.Identifier"][scheme="doi"]', 'meta[name="dc.identifier"]']);

  // Bounded JSON-LD inspection (max 4 script blocks, 32 KB each, 32 nodes total).
  let visited = 0;
  const walkLd = (node, depth = 0) => {
    if (!node || typeof node !== "object" || depth > 3 || ++visited > 32) return;
    if (Array.isArray(node)) { for (const item of node.slice(0, 12)) walkLd(item, depth + 1); return; }
    if (!pubRaw && typeof node.datePublished === "string") pubRaw = node.datePublished;
    if (!modRaw && typeof node.dateModified === "string") modRaw = node.dateModified;
    if (!doiRaw && typeof node.sameAs === "string" && /doi\.org\//i.test(node.sameAs)) doiRaw = node.sameAs;
    if (!doiRaw && typeof node.identifier === "string" && DOI_RE.test(node.identifier)) doiRaw = node.identifier;
    if (node.author) {
      const list = Array.isArray(node.author) ? node.author : [node.author];
      for (const a of list.slice(0, 3)) addAuthor(typeof a === "string" ? a : a?.name);
    }
    if (Array.isArray(node["@graph"])) walkLd(node["@graph"], depth + 1);
  };
  $('script[type="application/ld+json"]').slice(0, 4).each((_, el) => {
    const raw = $(el).text();
    if (!raw || raw.length > 32768) return;
    try { walkLd(JSON.parse(raw), 0); } catch {}
  });

  // Generic HTML time elements are handled exclusively by extractPageDates,
  // which requires an explicit publication or modification label.
  const pubDay = validPastOrToday(pubRaw);
  const modDay = validPastOrToday(modRaw);
  if (pubDay) meta.published_date = pubDay;
  if (modDay) meta.modified_date = modDay;
  if (authors.length) meta.authors = authors;
  const doiMatch = doiRaw ? DOI_RE.exec(doiRaw) : null;
  if (doiMatch) meta.doi = doiMatch[1].replace(/[.,;)\]]+$/, "");

  return Object.keys(meta).length ? meta : null;
}

// Publication and modification dates are reported independently: a page that
// declares only one still reports it. The bundle's metadata parser keeps its
// published_date (existing behaviour); page-dates adds modified_date and the
// basis for each value.
function mergeDates(metadata, dates) {
  const published = metadata?.published_date || dates?.published_date || null;
  const modified = dates?.modified_date || metadata?.modified_date || null;
  if (!published && !modified) return {};
  const evidence = dates?.date_evidence || { published: null, modified: null, note: "Dates are what the page or server declares; they are not independently verified." };
  const basis = (day, own) => !day ? null : own?.date === day ? own : { date: day, basis: "html_metadata" };
  const out = { ...evidence, published: basis(published, evidence.published), modified: basis(modified, evidence.modified) };
  delete out.modified_before_published;
  if (published && modified && modified < published) out.modified_before_published = true;
  return { ...(published ? { published_date: published } : {}), ...(modified ? { modified_date: modified } : {}), date_evidence: out };
}

export async function fetchPage(env, {
  url,
  max_chars = 30000,
}, options = {}) {
  const safe = publicUrl(url);
  const cap = Math.max(1000, Math.min(Number(max_chars) || 30000, 50000));

  const res = await httpText(safe, { timeoutMs: options.timeoutMs || 12000, maxBytes: Math.min(options.maxBytes || 2_000_000,2_000_000), allowPartial:true, signal: options.signal, accept: r => { const t = (r.headers.get("content-type") || "").toLowerCase(); if (r.ok && !/(text|html|json|xml|javascript)/.test(t)) throw failure(isPdfResponse(r.headers)?"PDF_CONTENT":"UNSUPPORTED_CONTENT_TYPE","Unsupported content type: " + t); }, headers: { "User-Agent": UA, "Accept": "text/html,text/plain,application/json,application/xml;q=0.9,*/*;q=0.5" } });
  if (!res.ok) {
    // A challenge served with a non-2xx status (Cloudflare uses 403 and 503) is an origin refusal, not a transient upstream error.
    if (challengeFromMarkup(res.text, res.headers)) throw Object.assign(failure("SOURCE_BLOCKED","Source returned an access challenge; no alternate fetch is attempted."),{status:res.status});
    throw Object.assign(failure("UPSTREAM_HTTP","HTTP " + res.status),{status:res.status,retryAfter:res.headers.get("retry-after")||undefined});
  }
  const type = (res.headers.get("content-type") || "").toLowerCase();
  if (!/(text|html|json|xml|javascript)/.test(type)) throw failure(isPdfResponse(res.headers)?"PDF_CONTENT":"UNSUPPORTED_CONTENT_TYPE","Unsupported content type: " + type);
  let text=res.text.trim(),title,extraction='text',tableRows=[],metadata=null,dates=null;
  if(type.includes('html')){
    const $=load(res.text);title=$('title').first().text().replace(/\s+/g,' ').trim().slice(0,1000);
    metadata=extractHtmlMetadata($,res.url);
    // Declared dates are read before <script> (JSON-LD) is removed.
    try{dates=extractPageDates($,res.headers);}catch{dates=null;}
    // Preserve the metadata projection for explicitly classified HTML dates.
    // Server Last-Modified is not a page-declared metadata field.
    if(dates?.published_date&&!metadata?.published_date)metadata={...metadata,published_date:dates.published_date};
    if(dates?.modified_date&&dates.date_evidence?.modified?.basis!=='http_last_modified'&&!metadata?.modified_date)metadata={...metadata,modified_date:dates.modified_date};
    $('script,style,noscript,nav,header,footer,aside,form,[role="navigation"],[aria-hidden="true"]').remove();
    const candidates=$('main,article,[role="main"]').toArray().sort((a,b)=>$(b).text().length-$(a).text().length);
    const root=candidates.length?$(candidates[0]):$('body');extraction=candidates.length?'main':'body';
    if(options.includeTables){
      root.find('table').slice(0,8).each((tableIndex,table)=>{
        $(table).find('tr').filter((_,row)=>$(row).closest('table')[0]===table).slice(0,24).each((rowIndex,row)=>{
          const cells=$(row).children('th,td').slice(0,12).toArray().map(cell=>$(cell).clone().find('table').remove().end().text().replace(/\s+/gu,' ').trim().slice(0,180));
          if(cells.length&&cells.some(Boolean))tableRows.push({table_index:tableIndex,row_index:rowIndex,cells});
        });
      });
      root.find('tr').each((_,row)=>{$(row).children('td,th').slice(0,-1).append(' | ');});
    }
    root.find('h1,h2,h3,h4,p,li,tr,pre,blockquote,section,div').each((_,element)=>{$(element).append('\n');});
    text=root.text().replace(/[ \t\r]+/g,' ').replace(/ *\n */g,'\n').replace(/\n{3,}/g,'\n\n').trim();
  }
  else{try{dates=extractPageDates(null,res.headers);}catch{dates=null;}}
  // Reject bot walls before they can become evidence (HTML and plain text; JSON/XML payloads are data, not interstitials).
  if(/html|text\/plain/.test(type)||res.headers.get("cf-mitigated"))assertNotChallenge({title:title??'',content:text},{headers:res.headers,status:res.status});
  if(!text)throw Object.assign(new Error('Page contains no readable source text.'),{code:'PAGE_EMPTY'});
  return { url: res.url, renderer: "direct-fetch", content_type: type, title:title??'', extraction, content: text.slice(0, cap), truncated: text.length > cap || Boolean(res.clipped), source_truncated:Boolean(res.clipped),...mergeDates(metadata,dates),...(metadata?{metadata}:{}),...(options.includeTables&&tableRows.length?{table_rows:tableRows}:{}) };
}

export async function githubSearch(env, {
  query,
  kind = "repositories",
  limit = 10,
}) {
  if (/(?:is|visibility)\s*:\s*(?:private|internal)\b/i.test(query)) throw new Error("Only public GitHub search is allowed.");
  const publicToken = env.GITHUB_PUBLIC_TOKEN_VERIFIED === "1" ? env.GITHUB_PUBLIC_TOKEN : undefined;
  if (kind === "code" && !publicToken) throw new Error("Public GitHub code search requires a verified public-only credential.");
  const publicQuery = kind === "code" ? query : query + " is:public";
  const n = Math.max(1, Math.min(Number(limit) || 10, 20));
  const endpoint = kind === "issues"
    ? "issues"
    : kind === "code"
      ? "code"
      : "repositories";
  const url =
    "https://api.github.com/search/" +
    endpoint +
    "?q=" + encodeURIComponent(publicQuery) +
    "&per_page=" + n;

  const headers = {
    "User-Agent": UA,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (kind === "code" && publicToken) headers.Authorization = "Bearer " + publicToken;

  const retryDelay = response => {
    const reset = response.headers.get("x-ratelimit-remaining") === "0" && Number(response.headers.get("x-ratelimit-reset"));
    return response.headers.get("retry-after") || (reset > 0 ? String(Math.max(1, Math.ceil(reset - Date.now() / 1000))) : undefined);
  };
  const res = await httpText(url, { headers, pinnedOrigin: "https://api.github.com", timeoutMs: 10000, maxBytes: 1_000_000,
    classifyResponse: response => (response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || !!response.headers.get("retry-after")?.trim())) || response.status === 429
      ? {status:429,retryAfter:retryDelay(response)} : undefined });
  if (!res.ok) {
    // GitHub's primary rate limit is a 403/429 with x-ratelimit-remaining: 0 and an epoch-seconds reset.
    const retryAfter = retryDelay(res);
    throw Object.assign(failure("UPSTREAM_HTTP", "GitHub HTTP " + res.status), { status: res.status, retryAfter });
  }
  let body;
  try {
    body = JSON.parse(res.text);
    if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.items)) throw 0;
  } catch { throw failure("INVALID_RESPONSE", "GitHub did not return valid search data."); }

  const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const text = (...values) => values.find(value => typeof value === "string" && value.length > 0) || "";
  const items = body.items.flatMap(item => {
    if (!object(item) || item.private === true || item.private != null && typeof item.private !== "boolean") return [];
    if (item.repository != null && !object(item.repository)) return [];
    const repository = item.repository;
    if (repository?.private === true || repository?.private != null && typeof repository.private !== "boolean") return [];
    const name = text(item.full_name, item.name, item.title, item.path);
    const rawUrl = text(item.html_url, repository?.html_url);
    if (!name || !rawUrl) return [];
    let url; try { url = publicUrl(rawUrl); } catch { return []; }
    return [{
      name,
      url,
      description: text(item.description, item.body, Array.isArray(item.text_matches) ? item.text_matches[0]?.fragment : undefined).slice(0, 2000),
      repository: text(repository?.full_name, typeof item.repository_url === "string" ? item.repository_url.split("/repos/")[1] : undefined, item.full_name) || undefined,
      stars: Number.isFinite(item.stargazers_count) ? item.stargazers_count : undefined,
      language: typeof item.language === "string" || item.language === null ? item.language : undefined,
      updated_at: typeof item.updated_at === "string" ? item.updated_at : undefined,
    }];
  });

  return {
    query,
    kind,
    total_count: body.total_count,
    incomplete_results: Boolean(body.incomplete_results),
    results: items.slice(0, n),
  };
}
