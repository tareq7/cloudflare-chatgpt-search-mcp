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
export async function httpText(raw, options = {}) {
  const { fetcher = globalThis.fetch, timeoutMs = 12000, maxBytes = 2_000_000, pinnedOrigin, signal: explicitSignal, maxRedirects = 5, allowPartial = false, binary = false, ...init } = options;
  const run = currentRun(), parent = explicitSignal || run?.signal;
  let url = publicUrl(raw), headers = new Headers(init.headers), reader, response, release,dispatched=false,completed=false;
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
      response=undefined;dispatched=false;completed=false;controller.signal.throwIfAborted();
      if (run && run.attempts >= run.maxAttempts) throw failure('BUDGET_EXHAUSTED', 'Operation request budget exhausted.');
      if(run?.beforeFetch) release=await run.beforeFetch(url,controller.signal);
      controller.signal.throwIfAborted();
      if (run && run.attempts >= run.maxAttempts) throw failure('BUDGET_EXHAUSTED', 'Operation request budget exhausted.');
      if (run) run.attempts++;
      startNetworkTimer();
      dispatched=true;
      response = await abortable(fetcher(url, { ...init, headers, redirect: 'manual', signal: controller.signal }), controller.signal);
      if (![301,302,303,307,308].includes(response.status)) break;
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
    if (Number(response.headers.get('content-length')) > maxBytes && !allowPartial) throw failure('RESPONSE_TOO_LARGE', 'Response exceeded byte limit.');
    reader = response.body?.getReader();
    const decoder = new TextDecoder(); let text='', bytes=0, clipped=false; const chunks=[];
    if (reader) while (true) {
      const chunk = await abortable(reader.read(), controller.signal); if (chunk.done) break;
      const remaining=maxBytes-bytes;
      if(chunk.value.byteLength>remaining){
        if(!allowPartial)throw failure('RESPONSE_TOO_LARGE','Response exceeded byte limit.');
        if(remaining>0){if(binary)chunks.push(chunk.value.subarray(0,remaining));else text+=decoder.decode(chunk.value.subarray(0,remaining),{stream:true});}
        bytes=maxBytes;clipped=true;break;
      }
      bytes += chunk.value.byteLength;
      if(binary)chunks.push(chunk.value);else text += decoder.decode(chunk.value, { stream: true });
    }
    if(binary){const body=new Uint8Array(bytes);let offset=0;for(const chunk of chunks){body.set(chunk,offset);offset+=chunk.byteLength;}completed=true;return {status:response.status,ok:response.ok,headers:response.headers,url,body,clipped};}text += decoder.decode();
    completed=true;
    return { status: response.status, ok: response.ok, headers: response.headers, url, text, clipped };
  } finally {
    try{release?.(response?.status,response?.headers,{dispatched,completed,cancelled:!!parent?.aborted,timed_out:controller.signal.aborted&&!parent?.aborted});}finally{
    pauseNetworkTimer(); parent?.removeEventListener('abort', abort);
    if (reader) reader.cancel().catch(() => {}); else response?.body?.cancel().catch(() => {});
    }
  }
}
