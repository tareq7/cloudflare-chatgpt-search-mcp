import { load } from "cheerio";
import { httpText, publicUrl, failure } from "./core/http.js";
import { utcDay } from "./core/search-quality.js";
import { extractPageDates, dateConflicts } from "./core/page-dates.js";
import { assertNotChallenge, challengeFromMarkup } from "./providers/challenge-pages.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:134.0) Gecko/20100101 Firefox/134.0";
const PDF_DISPOSITION = /\bfilename\*?=(?:UTF-8''|")?[^;"\r\n]*\.pdf(?:["';\s]|$)/i;
const DOI_RE = /\b(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)\b/;

// Cookie-consent containers: well-known consent-manager roots, an id/class token that names a
// consent banner, or a dialog labelled as consent. Matching is structural, so it works in any
// page language, and a container holding the article itself is never removed.
const CONSENT_SELECTOR = '#onetrust-banner-sdk,#usercentrics-root,#didomi-host,#cmpbox,.qc-cmp2-container,.cc-window,[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[id*="gdpr" i],[class*="gdpr" i],[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog';
const CONSENT_ROOTS = new Set(["onetrust-consent-sdk", "onetrust-banner-sdk", "CybotCookiebotDialog", "usercentrics-root", "didomi-host", "truste-consent-track", "cookie-law-info-bar", "cmpbox", "qc-cmp2-container", "fc-consent-root", "cc-window"]);
const CONSENT_TOKEN = /^(?:cookies?|consent|gdpr)[-_]?(?:banner|bar|notice|popup|modal|dialog|wall|overlay|consent)$/i;
const CONSENT_LABEL = /cookie|consent|gdpr|rgpd|dsgvo|クッキー|كوكيز|الارتباط/i;
function isConsentBanner(el) {
  if (el.name === "body" || el.name === "html") return false;
  const a = el.attribs || {}, tokens = [a.id || "", ...String(a.class || "").split(/\s+/)];
  if (tokens.some(t => CONSENT_ROOTS.has(t) || CONSENT_TOKEN.test(t))) return true;
  const dialog = el.name === "dialog" || a.role === "dialog" || a.role === "alertdialog" || a["aria-modal"] === "true";
  return dialog && CONSENT_LABEL.test(tokens.join(" ") + " " + (a["aria-label"] || ""));
}
// Readable text of an element in one iterative pass, without mutating the DOM. A block element
// ends a line, <br>/<hr> break it and a table cell is followed by a space (with tables, by " | "
// before the next cell of its row), so adjacent text never joins without whitespace. A
// superscript or subscript digit never joins the number before it ("45<sup>1</sup>" is not 451).
const BLOCKS = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "dt", "dd", "tr", "pre", "blockquote", "section", "div", "article", "figure", "figcaption", "caption", "address", "summary"]);
// Only inspect emitted text, skipping empty wrappers and comments.
const firstText = node => {
 const stack=[node];
 while(stack.length){
  const n=stack.pop();
  if(n?.type==='text'&&n.data)return n.data;
  if(n?.type==='comment')continue;
  for(let i=(n?.children?.length||0)-1;i>=0;i--)stack.push(n.children[i]);
 }
 return '';
};
const isCell = node => node.type === "tag" && (node.name === "td" || node.name === "th");
function blockText(root, { pipes = false, skipTables = false } = {}) {
  // `last` is the latest non-empty piece: reading the end of `out` itself would flatten it every time.
  let out = "", last = "";
  const emit = piece => { if (piece) { out += piece; last = piece; } };
  const stack = [], lastCells = new Map(), blockExit=Symbol("blockExit");
  const pushChildren = node => { for (let i = (node.children?.length || 0) - 1; i >= 0; i--) stack.push(node.children[i]); };
  pushChildren(root);
  while (stack.length) {
    const node = stack.pop();
    if (node===blockExit) { if(last&&!last.endsWith("\n"))emit("\n"); continue; }
    if (typeof node === "string") { emit(node); continue; }
    if (node.type === "text") { emit(node.data); continue; }
    if (node.type === "cdata") { pushChildren(node); continue; }
    if (node.type !== "tag" && node.type !== "script" && node.type !== "style") continue;
    const name = node.name;
    if (name === "br" || name === "hr") { emit("\n"); continue; }
    if (skipTables && name === "table") continue;
    if ((name === "sup" || name === "sub") && /\p{Nd}$/u.test(last.slice(-2)) && /^\p{Nd}/u.test(firstText(node))) emit(" ");
    if (isCell(node)) {
      const row = node.parent;
      if (pipes && row?.name === "tr" && !lastCells.has(row)) lastCells.set(row, row.children.findLast(isCell));
      stack.push(pipes && row?.name === "tr" && lastCells.get(row) !== node ? " | " : " ");
    } else if (BLOCKS.has(name)) { if(last&&!last.endsWith("\n"))emit("\n"); stack.push(blockExit); }
    pushChildren(node);
  }
  return out;
}
// The table a row belongs to (the nearest enclosing one, never an outer table).
const tableOf = row => { let node = row.parent; while (node && node.name !== "table") node = node.parent; return node; };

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
  const meta = {}, dateBasis = {};
  let matched = "";
  const metaContent = selectors => {
    for (const sel of selectors) {
      const val = $(sel).first().attr("content")?.trim();
      if (val) { matched = sel; return val; }
    }
    return "";
  };
  // The basis names the tag a date came from, as page-dates does ("meta:article:published_time").
  const metaBasis = () => "meta:" + /="([^"]+)"/.exec(matched)[1].toLowerCase();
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
  if (pubRaw) dateBasis.published = metaBasis();
  let modRaw = metaContent([
    'meta[property="article:modified_time"]',
    'meta[property="og:updated_time"]',
    'meta[name="last-modified"]',
  ]);
  if (modRaw) dateBasis.modified = metaBasis();
  let doiRaw = metaContent(['meta[name="citation_doi"]', 'meta[name="DC.Identifier"][scheme="doi"]', 'meta[name="dc.identifier"]']);

  // Bounded JSON-LD inspection (max 4 script blocks, 32 KB each, 32 nodes total).
  let visited = 0;
  const walkLd = (node, depth = 0) => {
    if (!node || typeof node !== "object" || depth > 3 || ++visited > 32) return;
    if (Array.isArray(node)) { for (const item of node.slice(0, 12)) walkLd(item, depth + 1); return; }
    if (!pubRaw && typeof node.datePublished === "string") { pubRaw = node.datePublished; dateBasis.published = "json_ld"; }
    if (!modRaw && typeof node.dateModified === "string") { modRaw = node.dateModified; dateBasis.modified = "json_ld"; }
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

  return { metadata: Object.keys(meta).length ? meta : null, dateBasis };
}

// Publication and modification dates are reported independently: a page that
// declares only one still reports it. The bundle's metadata parser keeps its
// published_date (existing behaviour); page-dates adds modified_date and the
// basis for each value. A different day declared by either parser is kept in
// date_evidence.conflicts with its own basis instead of being dropped.
function mergeDates(metadata, dates, dateBasis = {}) {
  const published = metadata?.published_date || dates?.published_date || null;
  const modified = dates?.modified_date || metadata?.modified_date || null;
  if (!published && !modified) return {};
  const evidence = dates?.date_evidence || { published: null, modified: null, note: "Dates are what the page or server declares; they are not independently verified." };
  const own = field => metadata?.[field + "_date"] ? { date: metadata[field + "_date"], basis: dateBasis[field] || "html_metadata" } : null;
  const basis = (day, field) => !day ? null : evidence[field]?.date === day ? evidence[field] : own(field);
  const out = { ...evidence, published: basis(published, "published"), modified: basis(modified, "modified") };
  delete out.modified_before_published;
  delete out.conflicts;
  if (published && modified && modified < published) out.modified_before_published = true;
  const conflicts = dateConflicts(out, [...["published", "modified"].flatMap(field => [evidence[field], own(field)].filter(Boolean).map(c => ({ field, ...c }))), ...(evidence.conflicts || [])]);
  if (conflicts.length) out.conflicts = conflicts;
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
  let text=res.text.trim(),title,extraction='text',tableRows=[],metadata=null,dates=null,dateBasis={};
  if(type.includes('html')){
    const $=load(res.text);title=$('title').first().text().replace(/\s+/g,' ').trim().slice(0,1000);
    ({metadata,dateBasis}=extractHtmlMetadata($,res.url));
    // Declared dates are read before <script> (JSON-LD) is removed.
    try{dates=extractPageDates($,res.headers);}catch{dates=null;}
    // Preserve the metadata projection for explicitly classified HTML dates.
    // Server Last-Modified is not a page-declared metadata field.
    if(dates?.published_date&&!metadata?.published_date)metadata={...metadata,published_date:dates.published_date};
    if(dates?.modified_date&&dates.date_evidence?.modified?.basis!=='http_last_modified'&&!metadata?.modified_date)metadata={...metadata,modified_date:dates.modified_date};
    $('script,style,noscript,nav,header,footer,aside,form,[role="navigation"],[aria-hidden="true"]').remove();
    // Mark the protected element itself and its ancestor chain once. Each
    // ancestor is visited at most once, even in deeply nested markup.
    const protectedNodes=new Set(),semantic=$('main,article,[role="main"]').toArray();
    for(const el of semantic){
      for(let n=el;n&&!protectedNodes.has(n);n=n.parent)protectedNodes.add(n);
    }
    const consent=$(CONSENT_SELECTOR).toArray().filter(isConsentBanner);
    if(consent.length){
      // Retain an article's sole substantive wrapper rather than erase it.
      // Compute subtree text presence once, even for nested candidates.
      const hasText=new Map(),stack=[[ $('body')[0],false ]];
      while(stack.length){
        const [n,exit]=stack.pop();if(!n)continue;
        if(!exit){stack.push([n,true]);for(const child of n.children||[])stack.push([child,false]);}
        else hasText.set(n,n.type==='text'?Boolean(n.data?.trim()):(n.children||[]).some(c=>hasText.get(c)));
      }
      const visited=new Set();
      for(const el of semantic){
        for(let n=el;n&&!visited.has(n);){
          visited.add(n);
          const children=(n.children||[]).filter(c=>hasText.get(c));
          if(children.length!==1||children[0].type!=='tag')break;
          n=children[0];protectedNodes.add(n);
        }
      }
      $(consent.filter(el=>!protectedNodes.has(el))).remove();
    }
    const candidates=$('main,article,[role="main"]').toArray().sort((a,b)=>$(b).text().length-$(a).text().length);
    const root=candidates.length?$(candidates[0]):$('body');extraction=candidates.length?'main':'body';
    if(options.includeTables){
      root.find('table').slice(0,8).each((tableIndex,table)=>{
        // Rows of this table only (not of a nested one); the scan stops at the 24th.
        const rows=[];
        for(const row of $(table).find('tr').toArray())if(tableOf(row)===table&&rows.push(row)>=24)break;
        rows.forEach((row,rowIndex)=>{
          const cells=row.children.filter(isCell).slice(0,12).map(cell=>blockText(cell,{skipTables:true}).replace(/\s+/gu,' ').trim().slice(0,180));
          if(cells.length&&cells.some(Boolean))tableRows.push({table_index:tableIndex,row_index:rowIndex,cells});
        });
      });
    }
    text=blockText(root[0],{pipes:Boolean(options.includeTables)}).replace(/[ \t\r]+/g,' ').replace(/ *\n */g,'\n').replace(/\n{3,}/g,'\n\n').trim();
  }
  else{try{dates=extractPageDates(null,res.headers);}catch{dates=null;}}
  // Reject bot walls before they can become evidence (HTML and plain text; JSON/XML payloads are data, not interstitials).
  if(/html|text\/plain/.test(type)||res.headers.get("cf-mitigated"))assertNotChallenge({title:title??'',content:text},{headers:res.headers,status:res.status});
  if(!text)throw Object.assign(new Error('Page contains no readable source text.'),{code:'PAGE_EMPTY'});
  const declared=mergeDates(metadata,dates,dateBasis);
  // The metadata projection follows the reported page-declared modified date; the other value is a recorded conflict.
  if(metadata&&declared.modified_date&&declared.date_evidence.modified.basis!=='http_last_modified')metadata.modified_date=declared.modified_date;
  return { url: res.url, renderer: "direct-fetch", content_type: type, title:title??'', extraction, content: text.slice(0, cap), truncated: text.length > cap || Boolean(res.clipped), source_truncated:Boolean(res.clipped),...declared,...(metadata?{metadata}:{}),...(options.includeTables&&tableRows.length?{table_rows:tableRows}:{}) };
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
