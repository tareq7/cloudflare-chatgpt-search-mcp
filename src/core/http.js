import { currentRun } from './deadline.js';
export function failure(code, message) { return Object.assign(new Error(message), { code }); }
export function publicUrl(raw) {
  const u = new URL(raw), h = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw failure('URL_BLOCKED', 'Only public HTTP URLs without credentials are allowed.');
  if (!h.includes('.') || h.includes(':') || /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(h) || h === 'metadata.google.internal') throw failure('URL_BLOCKED', 'Private or reserved host is blocked.');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const [a,b,c] = h.split('.').map(Number);
    if (a===0||a===10||a===127||a>=224||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&(b===168||b===0||b===88&&c===99)||a===100&&b>=64&&b<=127||a===198&&(b===18||b===19||b===51&&c===100)||a===203&&b===0&&c===113) throw failure('URL_BLOCKED', 'Private or reserved IP is blocked.');
  }
  u.hash = ''; return u.href;
}
function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
const charsetOf = value => /;\s*charset\s*=\s*["']?\s*([^"';\s,>]+)/i.exec(value || '')?.[1];
// Bounded HTML encoding prescan: consume comments and complete tags, and
// recognize only actual encoding attributes, never arbitrary attribute text.
function htmlCharset(head) {
  const tags= /<!--[\s\S]*?(?:-->|$)|<\/?[a-z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>|<![^>]*>|<\?[^>]*>/gi;
  for(const match of head.matchAll(tags)){
    const tag=match[0]; if(!/^<meta(?=[\s/>])/i.test(tag))continue;
    const attrs=new Map();
    const pattern=/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g;
    for(const a of tag.slice(5,-1).matchAll(pattern)){
      const name=a[1].toLowerCase();if(!attrs.has(name))attrs.set(name,a[2]??a[3]??a[4]??'');
    }
    const direct=attrs.get('charset')?.trim();
    const indirect=attrs.get('http-equiv')?.trim().toLowerCase()==='content-type'?/(?:^|[;\s])charset\s*=\s*["']?\s*([^"';\s,>]+)/i.exec(attrs.get('content')||'')?.[1]:undefined;
    const label=direct||indirect;
    if(label){
      // Unsupported labels do not consume the encoding declaration: a later
      // meta element can still identify the page's actual legacy charset.
      try{new TextDecoder(label);return label;}catch{/* Continue the bounded prescan. */}
    }
  }
}
// BOM, then Content-Type charset, then an in-document HTML meta / XML declaration; unknown labels decode as UTF-8.
export function sniffCharset(bytes, type = '', prescanBytes=2048) {
  if (bytes[0]===0xef&&bytes[1]===0xbb&&bytes[2]===0xbf) return 'utf-8';
  if (bytes[0]===0xfe&&bytes[1]===0xff) return 'utf-16be';
  if (bytes[0]===0xff&&bytes[1]===0xfe) return 'utf-16le';
  const declared = charsetOf(type); if (declared) return declared;
  const head = new TextDecoder('windows-1252').decode(bytes.subarray(0, prescanBytes)), t = type.toLowerCase(), bare = !t.trim();
  const found = (/html/.test(t) || bare && /<(?:!doctype\s+html|html|head|meta)\b/i.test(head)) && htmlCharset(head)
    || (/xml/.test(t) || bare) && /^\s*<\?xml\b[^>]*?\bencoding\s*=\s*["']([\w.:-]+)/i.exec(head)?.[1];
  if(!found)return 'utf-8';
  // All supported aliases normalize through TextDecoder, not a label regex.
  try {return /^utf-16/.test(new TextDecoder(found).encoding)?'utf-8':found;} catch {return 'utf-8';}
}
function textDecoderFor(label) { try { return new TextDecoder(label); } catch { return new TextDecoder(); } }
function textSink(type) {
  let decoder, pending = [], size = 0;
  const start = final => { const head = new Uint8Array(size); let offset = 0; for (const p of pending) { head.set(p, offset); offset += p.byteLength; } pending = undefined; decoder = textDecoderFor(sniffCharset(head, type)); return decoder.decode(head, { stream: !final }); };
  return {
    write(bytes) { if (decoder) return decoder.decode(bytes, { stream: true }); pending.push(bytes); size += bytes.byteLength; return size >= 2048 ? start(false) : ''; },
    end() { return decoder ? decoder.decode() : start(true); },
  };
}
export async function httpText(raw, options = {}) {
  // retryOnStatus: statuses the caller retries at once (without Retry-After). Such a
  // failure is reported to the admission hook as retry_pending, so the provider
  // circuit judges the retry's outcome instead of pausing the provider first.
  // A function is asked when the failure is known (status => boolean), so the caller
  // can decide with the time then remaining and retry exactly when it said it would.
  const { fetcher = globalThis.fetch, timeoutMs = 12000, maxBytes = 2_000_000, pinnedOrigin, signal: explicitSignal, maxRedirects = 5, allowPartial = false, binary = false, accept, classifyText, classifyResponse, retryOnStatus, ...init } = options;
  const run = currentRun(), parent = explicitSignal || run?.signal;
  let url = publicUrl(raw), headers = new Headers(init.headers), reader, response, release,dispatched=false,completed=false,selfLimited=false,observedStatus,observedHeaders;
  if (pinnedOrigin && (new URL(url).origin !== pinnedOrigin || new URL(url).protocol !== 'https:')) throw failure('URL_BLOCKED', 'Credentialed API origin is not allowed.');
  const controller = new AbortController();
  // Provider admission is bounded by the parent tool deadline, not charged to
  // the upstream's network response budget. Redirect hops share the remaining
  // active-network budget; waiting for their next admission pauses that budget.
  let timer, networkStarted, networkRemaining = timeoutMs;
  const pauseNetworkTimer = () => {
    clearTimeout(timer); timer=undefined;
    if(networkStarted!==undefined){networkRemaining-=Date.now()-networkStarted;networkStarted=undefined;}
  };
  const startNetworkTimer = () => {
    if(networkRemaining<=0){controller.abort(failure('DEADLINE_EXCEEDED','Network response deadline exceeded.'));controller.signal.throwIfAborted();}
    networkStarted=Date.now();
    timer=setTimeout(()=>controller.abort(failure('DEADLINE_EXCEEDED','Network response deadline exceeded.')),networkRemaining);
  };
  const abort = () => controller.abort(parent.reason || failure('CANCELLED', 'Request cancelled.'));
  if (parent?.aborted) abort(); else parent?.addEventListener('abort', abort, { once: true });
  try {
    for (let redirects=0;;redirects++) {
      response=undefined;dispatched=false;completed=false;selfLimited=false;observedStatus=undefined;observedHeaders=undefined;controller.signal.throwIfAborted();
      if (run && run.attempts >= run.maxAttempts) throw failure('BUDGET_EXHAUSTED', 'Operation request budget exhausted.');
      if(run?.beforeFetch) release=await run.beforeFetch(url,controller.signal);
      controller.signal.throwIfAborted();
      if (run && run.attempts >= run.maxAttempts) throw failure('BUDGET_EXHAUSTED', 'Operation request budget exhausted.');
      if (run) run.attempts++;
      startNetworkTimer();
      dispatched=true;
      response = await abortable(fetcher(url, { ...init, headers, redirect: 'manual', signal: controller.signal }), controller.signal);
      if (![301,302,303,307,308].includes(response.status)) {
        const observed=classifyResponse?.(response);
        if(observed){observedStatus=observed.status;observedHeaders=new Headers(response.headers);if(observed.retryAfter!=null)observedHeaders.set('retry-after',String(observed.retryAfter));}
        break;
      }
      pauseNetworkTimer();
      response.body?.cancel().catch(() => {}); release?.(response.status,response.headers); release=undefined;
      if (pinnedOrigin) throw failure('REDIRECT_DENIED', 'Credentialed API redirects are disabled.');
      if (redirects >= maxRedirects) throw failure('TOO_MANY_REDIRECTS', 'Redirect limit exceeded.');
      const location = response.headers.get('location');
      if (!location) throw failure('INVALID_REDIRECT', 'Redirect destination missing.');
      const next = publicUrl(new URL(location, url).href);
      if (new URL(next).origin !== new URL(url).origin) headers = new Headers([...headers].filter(([key]) => ['accept','accept-language','user-agent'].includes(key)));
      if (response.status === 303 || [301,302].includes(response.status) && init.method === 'POST') { init.method='GET'; delete init.body; headers.delete('content-type'); }
      url = next;
    }
    // Locally imposed limits are not upstream failures; they are reported as self_limited.
    if (accept) { selfLimited=true; await accept(response); selfLimited=false; }
    // A non-2xx body is never required in full: clip it so the caller can act on the status first.
    const tolerateOversize = allowPartial || !response.ok;
    if (Number(response.headers.get('content-length')) > maxBytes && !tolerateOversize) { selfLimited=true; throw failure('RESPONSE_TOO_LARGE', 'Response exceeded byte limit.'); }
    reader = response.body?.getReader();
    const decoder = textSink(response.headers.get('content-type') || ''); let text='', bytes=0, clipped=false; const chunks=[];
    if (reader) while (true) {
      const chunk = await abortable(reader.read(), controller.signal); if (chunk.done) break;
      const remaining=maxBytes-bytes;
      if(chunk.value.byteLength>remaining){
        if(!tolerateOversize){selfLimited=true;throw failure('RESPONSE_TOO_LARGE','Response exceeded byte limit.');}
        if(remaining>0){if(binary)chunks.push(chunk.value.subarray(0,remaining));else text+=decoder.write(chunk.value.subarray(0,remaining));}
        bytes=maxBytes;clipped=true;break;
      }
      bytes += chunk.value.byteLength;
      if(binary)chunks.push(chunk.value);else text += decoder.write(chunk.value);
    }
    if(binary){const body=new Uint8Array(bytes);let offset=0;for(const chunk of chunks){body.set(chunk,offset);offset+=chunk.byteLength;}completed=true;return {status:response.status,ok:response.ok,headers:response.headers,url,body,clipped};}text += decoder.end();
    // Classify complete provider-specific application throttles before releasing
    // the admission ticket; never turn a clipped or non-success body into a throttle.
    const observed=!clipped&&response.ok&&classifyText?.(text);
    if(observed){observedStatus=observed.status;observedHeaders=new Headers(response.headers);if(observed.retryAfter!=null)observedHeaders.set('retry-after',String(observed.retryAfter));}
    completed=true;
    return { status: response.status, ok: response.ok, headers: response.headers, url, text, clipped };
  } finally {
    const finalStatus=observedStatus??response?.status,finalHeaders=observedHeaders??response?.headers;
    const retryPending=completed&&!controller.signal.aborted&&!parent?.aborted&&!finalHeaders?.get('retry-after')&&(typeof retryOnStatus==='function'?retryOnStatus(finalStatus)===true:Array.isArray(retryOnStatus)&&retryOnStatus.includes(finalStatus));
    try{release?.(finalStatus,finalHeaders,{dispatched,completed,self_limited:selfLimited&&!completed,cancelled:!!parent?.aborted,timed_out:controller.signal.aborted&&!parent?.aborted,...(retryPending?{retry_pending:true}:{})});}finally{
    pauseNetworkTimer(); parent?.removeEventListener('abort', abort);
    if (reader) reader.cancel().catch(() => {}); else response?.body?.cancel().catch(() => {});
    }
  }
}
