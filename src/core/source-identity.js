// Lightweight, conservative source identity. This is NOT a full Public Suffix
// List implementation: an embedded subset of ICANN multi-label suffixes and
// PRIVATE-section hosting suffixes is combined with a narrow ccTLD heuristic.
// Every result reports its basis so callers can see when a guess was made.
// Grouping errs toward treating unknown hosts as distinct registrable domains
// only where the suffix is well known; ownership, syndication and common
// control remain undetected. No network requests are made.

// ICANN-section multi-label suffixes (subset). Single-label TLDs are implicit.
const ICANN_MULTI = new Set(`
co.uk org.uk me.uk ltd.uk plc.uk net.uk sch.uk ac.uk gov.uk nhs.uk police.uk mod.uk
com.au net.au org.au edu.au gov.au asn.au id.au
co.nz org.nz net.nz ac.nz govt.nz school.nz geek.nz kiwi.nz
co.jp ne.jp or.jp ac.jp go.jp ed.jp gr.jp lg.jp ad.jp
co.kr or.kr ne.kr ac.kr go.kr re.kr
com.cn net.cn org.cn gov.cn edu.cn ac.cn
com.hk org.hk net.hk edu.hk gov.hk idv.hk
com.tw org.tw net.tw edu.tw gov.tw idv.tw
com.sg org.sg net.sg edu.sg gov.sg
com.my org.my net.my edu.my gov.my
co.in net.in org.in firm.in gen.in ind.in ac.in edu.in res.in gov.in nic.in
com.pk org.pk net.pk edu.pk gov.pk
com.br net.br org.br gov.br edu.br art.br blog.br
com.ar org.ar net.ar gob.ar edu.ar gov.ar
com.mx org.mx net.mx gob.mx edu.mx
com.co org.co net.co gov.co edu.co
com.pe org.pe gob.pe edu.pe
com.cl gob.cl
com.es org.es gob.es edu.es nom.es
com.fr asso.fr gouv.fr
co.il org.il net.il ac.il gov.il muni.il
co.za org.za net.za gov.za ac.za edu.za
com.ng org.ng gov.ng edu.ng
co.ke or.ke go.ke ac.ke
com.eg org.eg gov.eg edu.eg eun.eg
com.sa net.sa org.sa gov.sa edu.sa med.sa pub.sa sch.sa
com.ae net.ae org.ae gov.ae ac.ae sch.ae
com.qa net.qa org.qa gov.qa edu.qa
com.kw net.kw org.kw gov.kw edu.kw
com.bh net.bh org.bh gov.bh edu.bh
com.om net.om org.om gov.om edu.om co.om
com.jo net.jo org.jo gov.jo edu.jo
com.lb net.lb org.lb gov.lb edu.lb
com.ma net.ma org.ma gov.ma ac.ma co.ma
com.dz org.dz net.dz gov.dz edu.dz
com.tn org.tn net.tn gov.tn edu.tn ens.tn
com.tr org.tr net.tr gov.tr edu.tr av.tr bel.tr
com.ru org.ru net.ru
com.ua org.ua net.ua gov.ua edu.ua
co.id or.id ac.id go.id web.id sch.id
com.ph org.ph net.ph gov.ph edu.ph
co.th or.th ac.th go.th in.th
com.vn net.vn org.vn gov.vn edu.vn
gc.ca
`.trim().split(/\s+/));

// PRIVATE-section suffixes (subset): subdomains are typically independent
// tenants. Treat the tenant label as the registrable unit, never the platform.
const PRIVATE = new Set(`
github.io gitlab.io pages.dev workers.dev netlify.app vercel.app herokuapp.com
web.app firebaseapp.com appspot.com azurewebsites.net cloudfront.net
s3.amazonaws.com blogspot.com wordpress.com substack.com tumblr.com
readthedocs.io fly.dev onrender.com glitch.me neocities.org translate.goog
`.trim().split(/\s+/));

// Generic second-level labels commonly used beneath unlisted ccTLDs. Applied
// only for two-letter TLDs and reported as a heuristic basis.
const CC_SECOND_LEVEL = new Set(['com','net','org','gov','gob','gouv','govt','edu','ac','co','or','ne','go','mil','sch','nic','ltd','plc','biz','info']);

export function normalizeHost(raw) {
  let host = String(raw || '').trim().toLowerCase();
  try { if (/^[a-z][a-z0-9+.-]*:\/\//.test(host)) host = new URL(host).hostname; } catch { return ''; }
  return host.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}
const isIp = host => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':');

export function registrableDomain(raw) {
  const host = normalizeHost(raw);
  if (!host || isIp(host)) return {hostname:host, registrable_domain:null, public_suffix:null, basis:host ? 'ip_address' : 'invalid'};
  const labels = host.split('.').filter(Boolean);
  if (labels.length < 2) return {hostname:host, registrable_domain:null, public_suffix:labels[0] || null, basis:'single_label'};
  // Longest listed suffix wins, as in the PSL algorithm.
  for (let i = 0; i < labels.length - 1; i++) {
    const suffix = labels.slice(i).join('.');
    const priv = PRIVATE.has(suffix);
    if (priv || ICANN_MULTI.has(suffix)) {
      if (i === 0) return {hostname:host, registrable_domain:null, public_suffix:suffix, basis:priv ? 'private_suffix_platform_apex' : 'public_suffix_only'};
      return {hostname:host, registrable_domain:labels.slice(i - 1).join('.'), public_suffix:suffix, basis:priv ? 'psl_subset_private' : 'psl_subset_icann'};
    }
  }
  const tld = labels.at(-1), second = labels.at(-2);
  if (tld.length === 2 && CC_SECOND_LEVEL.has(second)) {
    if (labels.length === 2) return {hostname:host, registrable_domain:null, public_suffix:second + '.' + tld, basis:'public_suffix_only'};
    return {hostname:host, registrable_domain:labels.slice(-3).join('.'), public_suffix:second + '.' + tld, basis:'heuristic_cc_second_level'};
  }
  return {hostname:host, registrable_domain:labels.slice(-2).join('.'), public_suffix:tld, basis:'single_label_tld'};
}

// Intermediaries that republish another origin. Unwrapping yields a candidate
// original URL; it is never proof the intermediary copy is faithful.
function decodeTranslateHost(label) {
  // Google Translate proxy: dots become '-', literal '-' becomes '--'.
  return label.replace(/--/g, '\u0000').replace(/-/g, '.').replace(/\u0000/g, '-');
}
function safeUrl(raw, {keepHash = false} = {}) {
  try {
    const u = new URL(raw);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null;
    if (!keepHash) u.hash = '';
    return u;
  } catch { return null; }
}
// Wrapped origins are kept verbatim, so encoded query and fragment delimiters
// (%26, %3D, %23) stay encoded. Only a wrapper whose entire embedded URL is
// itself encoded (http%3A...) is percent-decoded, and a malformed sequence
// yields no candidate instead of throwing.
function embeddedOrigin(rest, defaultScheme) {
  let value = String(rest || '');
  if (/^https?%3a/i.test(value)) {
    try { value = decodeURIComponent(value); } catch { return null; }
  }
  if (/^https?:\/\//i.test(value)) return value;
  // Some proxies collapse the scheme separator to a single slash.
  if (/^https?:\/[^/]/i.test(value)) return value.replace(/^(https?:)\//i, '$1//');
  return defaultScheme ? defaultScheme + value : null;
}
export function originCandidates(raw) {
  try {
    // The fragment of the wrapper can belong to the embedded origin URL, so it
    // is kept for candidate construction; the outer identity URL drops it.
    const u = safeUrl(raw, {keepHash:true});
    if (!u) return [];
    const host = normalizeHost(u.hostname), out = [];
    const add = (candidate, via) => {
      const parsed = candidate ? safeUrl(candidate, {keepHash:true}) : null;
      if (parsed && normalizeHost(parsed.hostname) !== host && !out.some(c => c.url === parsed.href)) out.push({url:parsed.href, via, method:'url_pattern_candidate'});
    };
    const tail = u.search + u.hash;
    if (host === 'web.archive.org' || host === 'wayback.archive.org') {
      const m = (u.pathname + tail).match(/^\/web\/[0-9a-z_*]+\/(.+)$/i);
      if (m) add(embeddedOrigin(m[1], 'http://'), 'internet_archive');
    } else if (['archive.ph','archive.today','archive.is','archive.li','archive.md','archive.vn','archive.fo'].includes(host)) {
      const m = (u.pathname + tail).match(/^\/(?:newest|oldest|\d{14})\/(.+)$/);
      if (m) add(embeddedOrigin(m[1], null), 'archive_today');
    } else if (host === 'r.jina.ai') {
      add(embeddedOrigin(u.pathname.slice(1) + tail, null), 'jina_reader');
    } else if (host === 'webcache.googleusercontent.com') {
      const m = u.searchParams.get('q')?.match(/^cache:(?:(?!https?:)[^:\s]+:)?(.+)$/);
      if (m) add(embeddedOrigin(m[1], 'https://'), 'google_cache');
    } else if (host.endsWith('.cdn.ampproject.org')) {
      const m = u.pathname.match(/^\/[a-z]\/(s\/)?(.+)$/);
      if (m) add((m[1] ? 'https://' : 'http://') + m[2] + tail, 'amp_cache');
    } else if (host.endsWith('.translate.goog')) {
      const label = host.slice(0, -'.translate.goog'.length);
      if (label && !label.includes('.')) {
        const params = new URLSearchParams(u.search);
        for (const k of [...params.keys()]) if (k.startsWith('_x_tr_')) params.delete(k);
        const q = params.toString();
        add('https://' + decodeTranslateHost(label) + u.pathname + (q ? '?' + q : '') + u.hash, 'google_translate_proxy');
      }
    }
    return out;
  } catch { return []; }
}

// Identity for independence heuristics: the unwrapped origin's registrable
// domain when an intermediary pattern matches, otherwise the host's own.
export function sourceIdentity(raw) {
  const u = safeUrl(raw);
  if (!u) return null;
  const own = registrableDomain(u.hostname), origins = originCandidates(raw);
  const origin = origins.length ? registrableDomain(new URL(origins[0].url).hostname) : null;
  const unit = origin?.registrable_domain || origin?.hostname || own.registrable_domain || own.hostname;
  return {
    url:u.href, origin:u.origin, hostname:own.hostname, registrable_domain:own.registrable_domain,
    public_suffix:own.public_suffix, suffix_basis:own.basis,
    ...(origins.length ? {origin_candidates:origins.map(c => ({...c, registrable_domain:registrableDomain(new URL(c.url).hostname).registrable_domain}))} : {}),
    independence_unit:unit,
    independence_basis:origin ? 'intermediary_origin_candidate' : own.registrable_domain ? 'registrable_domain' : 'hostname',
  };
}
export const independenceUnit = raw => sourceIdentity(raw)?.independence_unit || '';
export const sameSite = (a, b) => { const x = independenceUnit(a), y = independenceUnit(b); return !!x && x === y; };
export const SOURCE_IDENTITY_LIMITATIONS = Object.freeze([
  'Registrable domains use an embedded Public Suffix List subset plus a two-letter ccTLD heuristic; suffix_basis reports which applied.',
  'Intermediary unwrapping (archives, caches, readers, translation and AMP proxies) yields origin candidates only; copies may differ from the origin.',
  'A shared registrable domain does not prove common authorship, and distinct domains do not prove independence (syndication, ownership and copying remain undetected).',
]);
