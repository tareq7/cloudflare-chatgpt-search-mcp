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
export function protectEvidence(record){
 const titleFlags=injectionIndicators(record.title||'');
 const contentFlags=injectionIndicators(record.content||record.snippet||'');
 const flags=[...new Set([...titleFlags,...contentFlags])];
 return {...record,content_is_untrusted:true,source_flags:flags,...(titleFlags.length?{title:'[quarantined source title]'}:{}),...(contentFlags.length?{content:'',snippet:'',content_quarantined:true}:{})};
}
