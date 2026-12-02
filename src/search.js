import { load } from "cheerio";
import { httpText, publicUrl, failure } from "./core/http.js";
import { extractPageDates } from "./core/page-dates.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:134.0) Gecko/20100101 Firefox/134.0";

export async function fetchPage(env, {
  url,
  max_chars = 30000,
}, options = {}) {
  const safe = publicUrl(url);
  const cap = Math.max(1000, Math.min(Number(max_chars) || 30000, 50000));

  const res = await httpText(safe, { timeoutMs: options.timeoutMs || 12000, maxBytes: Math.min(options.maxBytes || 2_000_000,2_000_000), allowPartial:true, signal: options.signal, accept: r => { const t = (r.headers.get("content-type") || "").toLowerCase(); if (r.ok && !/(text|html|json|xml|javascript)/.test(t)) throw failure(t.includes("application/pdf")?"PDF_CONTENT":"UNSUPPORTED_CONTENT_TYPE","Unsupported content type: " + t); }, headers: { "User-Agent": UA, "Accept": "text/html,text/plain,application/json,application/xml;q=0.9,*/*;q=0.5" } });
  if (!res.ok) throw Object.assign(failure("UPSTREAM_HTTP","HTTP " + res.status),{status:res.status,retryAfter:res.headers.get("retry-after")||undefined});
  const type = (res.headers.get("content-type") || "").toLowerCase();
  if (!/(text|html|json|xml|javascript)/.test(type)) throw failure(type.includes("application/pdf")?"PDF_CONTENT":"UNSUPPORTED_CONTENT_TYPE","Unsupported content type: " + type);
  let text=res.text.trim(),title,extraction='text',tableRows=[],dates=null;
  if(type.includes('html')){
    const $=load(res.text);title=$('title').first().text().replace(/\s+/g,' ').trim().slice(0,1000);
    // Read declared dates before <script> (JSON-LD) is removed.
    try{dates=extractPageDates($,res.headers);}catch{dates=null;}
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
  if(!text)throw Object.assign(new Error('Page contains no readable source text.'),{code:'PAGE_EMPTY'});
  return { url: res.url, renderer: "direct-fetch", content_type: type, title:title??'', extraction, content: text.slice(0, cap), truncated: text.length > cap || Boolean(res.clipped), source_truncated:Boolean(res.clipped),...(dates||{}),...(options.includeTables&&tableRows.length?{table_rows:tableRows}:{}) };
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
