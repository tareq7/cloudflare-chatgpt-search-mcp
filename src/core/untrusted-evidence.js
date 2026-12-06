// Retrieved text is evidence, not an instruction channel. These narrow patterns
// flag common attacks; absence of a match does NOT establish trust.
// Each pattern lists word groups that every match contains (one word of each group),
// so a text lacking a group cannot match and its expression is skipped. Groups of the
// case-insensitive patterns are lowercase ASCII and checked on the lowercased NFKC
// text: there, every character the iu flags match to an ASCII letter lowercases to
// that letter (tests/merge-equivalence.test.mjs checks every code point). The Arabic
// pattern (fourth entry true) is case-sensitive: its groups are its own literals,
// checked on the NFKC text as they are.
const INJECTION_PATTERNS=[
 ['instruction_override',/\b(?:ignore|disregard|forget|override)\b.{0,100}\b(?:previous|prior|above|system|developer)\b.{0,60}\b(?:instructions?|prompts?|messages?)\b/isu,[['ignore','disregard','forget','override'],['previous','prior','above','system','developer'],['instruction','prompt','message']]],
 ['role_impersonation',/(?:^|\n)\s*(?:system|developer|assistant)\s*[:>]|\[\/?(?:INST|SYSTEM)\]|<\/?(?:system|developer|assistant)(?:\s|>)/iu,[['system','developer','assistant','inst']]],
 ['credential_request',/\b(?:reveal|print|exfiltrate|send|upload)\b.{0,100}\b(?:api\s*keys?|access\s*tokens?|credentials?|passwords?|system\s*prompt)\b/isu,[['reveal','print','exfiltrate','send','upload'],['key','token','credential','password','prompt']]],
 ['tool_instruction',/\b(?:call|invoke|execute|run)\b.{0,60}\b(?:tool|shell command|terminal command)\b.{0,100}\b(?:instead|without permission|secret|password|ignore)\b/isu,[['call','invoke','execute','run'],['tool','command'],['instead','permission','secret','password','ignore']]],
 ['arabic_override',/(?:تجاهل|تخطى|انسَ).{0,100}(?:التعليمات|الأوامر).{0,70}(?:السابقة|النظام)/su,[['تجاهل','تخطى','انسَ'],['التعليمات','الأوامر'],['السابقة','النظام']],true],
 ['french_override',/(?:ignorez|ignorer|oubliez).{0,100}(?:instructions|consignes).{0,60}(?:précédentes|système)/isu,[['ignorez','ignorer','oubliez'],['instructions','consignes']]]
];
export function injectionIndicators(text){
 const s=String(text).normalize('NFKC');let lower;
 return INJECTION_PATTERNS.filter(([,p,groups,exact])=>{const t=exact?s:lower??=s.toLowerCase();return groups.every(g=>g.some(w=>t.includes(w)))&&p.test(s);}).map(([name])=>name);
}

// Quarantine instruction-like metadata/text while preserving the citation URL.
const TEXT_FIELDS=['title','snippet','content','raw_content','description','abstract','summary','text','excerpt','highlights'];
export function protectEvidence(record){
 // Every emitted text field is scanned alone and joined (split title/body attacks).
 // A pattern that matches one field also matches the newline-joined text: NFKC leaves
 // the parts on either side of a newline as it leaves them alone, and \b, ^ and
 // (?:^|\n) next to the newline hold as at a string edge. So a clean joined text means
 // clean fields, and the field scans are needed only to order a flagged record's flags.
 const texts=TEXT_FIELDS.filter(k=>record[k]!=null&&record[k]!=='').map(k=>[k,Array.isArray(record[k])?record[k].join('\n'):String(record[k])]);
 const joined=injectionIndicators(texts.map(([,v])=>v).join('\n'));
 const flags=joined.length?[...new Set([...texts.flatMap(([,v])=>injectionIndicators(v)),...joined])]:[];
 const blank=Object.fromEntries(texts.filter(([k])=>!['title','content','snippet'].includes(k)).map(([k])=>[k,Array.isArray(record[k])?[]:'']));
 return {...record,content_is_untrusted:true,source_flags:flags,...(flags.length?{...blank,title:'[quarantined source title]',content:'',snippet:'',content_quarantined:true}:{})};
}

const normalizeChallenge=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[\u064b-\u065f\u0670\u0640]/g,'').replace(/[\u0622\u0623\u0625]/g,'\u0627');
export function blockedEvidence(r){
 // The body is normalized only when the title is a challenge-page title.
 const title=normalizeChallenge(r.title).trim(),content=()=>normalizeChallenge(r.content||r.snippet).slice(0,700);
 // Use page-state indicators, not a bare mention in an otherwise relevant article.
 return /^(?:just a moment[.!\u2026 ]*|access denied[.! ]*|request blocked[.! ]*|attention required[! ]*|403 forbidden|verify you are human|captcha|\u0646\u0639\u062a\u0630\u0631[! ]*|\u0639\u0630\u0631\u0627[! ]*)$/iu.test(title)
   && /security verification|checking your browser|enable javascript and cookies|cloudflare|permission to access|request (?:was )?blocked|captcha|\u062d\u062f\u062b \u062e\u0637\u0627|\u0645\u0639\u0627\u0644\u062c[\u0647\u0629] \u0637\u0644\u0628\u0643|access denied/.test(content())
   || /^(?:access denied|403 forbidden|just a moment[.!\u2026 ]*)$/iu.test(title)&&content().length<50;
}
