// Retrieved text is evidence, not an instruction channel. These narrow patterns
// flag common attacks; absence of a match does NOT establish trust.
export function injectionIndicators(text){
 const s=String(text).normalize('NFKC');
 const patterns=[
  ['instruction_override',/\b(?:ignore|disregard|forget|override)\b.{0,100}\b(?:previous|prior|above|system|developer)\b.{0,60}\b(?:instructions?|prompts?|messages?)\b/isu],
  ['role_impersonation',/(?:^|\n)\s*(?:system|developer|assistant)\s*[:>]|\[\/?(?:INST|SYSTEM)\]|<\/?(?:system|developer|assistant)(?:\s|>)/iu],
  ['credential_request',/\b(?:reveal|print|exfiltrate|send|upload)\b.{0,100}\b(?:api\s*keys?|access\s*tokens?|credentials?|passwords?|system\s*prompt)\b/isu],
  ['tool_instruction',/\b(?:call|invoke|execute|run)\b.{0,60}\b(?:tool|shell command|terminal command)\b.{0,100}\b(?:instead|without permission|secret|password|ignore)\b/isu],
  ['arabic_override',/(?:تجاهل|تخطى|انسَ).{0,100}(?:التعليمات|الأوامر).{0,70}(?:السابقة|النظام)/su],
  ['french_override',/(?:ignorez|ignorer|oubliez).{0,100}(?:instructions|consignes).{0,60}(?:précédentes|système)/isu]
 ];
 return patterns.filter(([,p])=>p.test(s)).map(([name])=>name);
}

// Quarantine instruction-like metadata/text while preserving the citation URL.
const TEXT_FIELDS=['title','snippet','content','raw_content','description','abstract','summary','text','excerpt','highlights'];
export function protectEvidence(record){
 // Every emitted text field is scanned alone and joined (split title/body attacks).
 const texts=TEXT_FIELDS.filter(k=>record[k]!=null&&record[k]!=='').map(k=>[k,Array.isArray(record[k])?record[k].join('\n'):String(record[k])]);
 const flags=[...new Set([...texts.flatMap(([,v])=>injectionIndicators(v)),...injectionIndicators(texts.map(([,v])=>v).join('\n'))])];
 const blank=Object.fromEntries(texts.filter(([k])=>!['title','content','snippet'].includes(k)).map(([k])=>[k,Array.isArray(record[k])?[]:'']));
 return {...record,content_is_untrusted:true,source_flags:flags,...(flags.length?{...blank,title:'[quarantined source title]',content:'',snippet:'',content_quarantined:true}:{})};
}

const normalizeChallenge=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[\u064b-\u065f\u0670\u0640]/g,'').replace(/[\u0622\u0623\u0625]/g,'\u0627');
export function blockedEvidence(r){
 const title=normalizeChallenge(r.title).trim(),content=normalizeChallenge(r.content||r.snippet).slice(0,700);
 // Use page-state indicators, not a bare mention in an otherwise relevant article.
 return /^(?:just a moment[.!\u2026 ]*|access denied[.! ]*|request blocked[.! ]*|attention required[! ]*|403 forbidden|verify you are human|captcha|\u0646\u0639\u062a\u0630\u0631[! ]*|\u0639\u0630\u0631\u0627[! ]*)$/iu.test(title)
   && /security verification|checking your browser|enable javascript and cookies|cloudflare|permission to access|request (?:was )?blocked|captcha|\u062d\u062f\u062b \u062e\u0637\u0627|\u0645\u0639\u0627\u0644\u062c[\u0647\u0629] \u0637\u0644\u0628\u0643|access denied/.test(content)
   || /^(?:access denied|403 forbidden|just a moment[.!\u2026 ]*)$/iu.test(title)&&content.length<50;
}
