// Bot walls and challenge pages (Cloudflare "Just a moment", captcha, "Access
// denied") are the origin refusing an automated reader. They are rejected on
// every fetch path, and a refusal is never retried through another fetcher.
//
// This extends core/untrusted-evidence.js blockedEvidence, which only recognizes
// a few exact titles. Detection stays structural: a challenge title or phrase
// together with a short page, or the platform's own challenge header. A long
// article that merely mentions captchas is not a challenge.
import {blockedEvidence} from '../core/untrusted-evidence.js';
import {failure} from '../core/http.js';

const normalize=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
const CHALLENGE_TITLE=/^(?:just a moment[.!… ]*|attention required[! ]*(?:\|\s*cloudflare)?|sorry, you have been blocked|you have been blocked|access denied|403 forbidden|pardon our interruption|one more step|are you a (?:robot|human)\??|robot check|human verification|verify you are (?:a )?human|security check|ddos protection by .+|request blocked|bot verification|captcha(?: required)?|checking your browser.*)$/u;
const CHALLENGE_PHRASE=/enable javascript and cookies to continue|checking (?:if the site connection is secure|your browser before accessing)|verify(?:ing)? (?:that )?you are (?:a )?human|needs to review the security of your connection|unusual traffic from your (?:computer|network)|why have i been blocked|cloudflare ray id|performance (?:&|and) security by cloudflare|complete the security check|press (?:&|and) hold to confirm|ddos protection by|incapsula incident id|you have been blocked|request (?:was )?blocked|access denied/u;
// A challenge interstitial is a short page. Longer text is real content.
const SHORT_PAGE=2500;
const headerOf=(headers,name)=>typeof headers?.get==='function'?headers.get(name):headers?.[name];

// Returns a short reason string when the response is a challenge, else null.
// Accepts a fetched page ({title,content}) and, when known, the response headers.
export function challengeReason(page,headers=page?.headers){
 if(!page||typeof page!=='object')return null;
 if(/\bchallenge\b/i.test(String(headerOf(headers,'cf-mitigated')||'')))return 'cf_mitigated_header';
 const title=normalize(page.title),body=normalize(page.content||page.snippet||page.text||'');
 const head=body.slice(0,SHORT_PAGE);
 if(blockedEvidence({title:page.title,content:page.content,snippet:page.snippet}))return 'access_challenge';
 const shortPage=body.length<SHORT_PAGE;
 if(CHALLENGE_TITLE.test(title)&&(shortPage||CHALLENGE_PHRASE.test(head)))return 'challenge_title';
 if(shortPage&&body.length>0&&CHALLENGE_PHRASE.test(head)&&/^(?:just a moment|checking your browser|verify|access denied|attention required|please wait|enable javascript|one more step)/u.test(body))return 'challenge_text';
 return null;
}

// Throws SOURCE_BLOCKED (never retried through Reader, a PDF reader or a
// browser). `status` is the origin's HTTP status when it is known, so a 403
// challenge is also a restricted origin for the existing refusal policy.
export function assertNotChallenge(page,{headers,status}={}){
 const reason=challengeReason(page,headers);
 if(!reason)return page;
 const code=Number(status??page?.status);
 throw Object.assign(failure('SOURCE_BLOCKED','Source returned an access challenge; no alternate fetch is attempted.'),{reason,...(Number.isInteger(code)&&code>0?{status:code}:{})});
}

// Challenge detection for an unparsed response body (HTML markup or a binary
// response read as text): read the <title> and the visible text of the head.
export function challengeFromMarkup(markup,headers){
 const head=String(markup||'').slice(0,8192);
 if(!head&&!headers)return null;
 if(/^%PDF-/.test(head))return null;
 const title=/<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(head)?.[1]||'';
 const content=head.replace(/<(?:script|style)[\s\S]*?<\/(?:script|style)>/gi,' ').replace(/<[^>]+>/g,' ').replace(/&nbsp;|&#160;/g,' ');
 return challengeReason({title,content},headers);
}
export const challengeFromBytes=(bytes,headers)=>challengeFromMarkup(new TextDecoder('utf-8',{fatal:false}).decode((bytes||new Uint8Array()).subarray(0,8192)),headers);

// An origin refusal: a restricted HTTP status or a challenge. Neither may be retried
// through an alternate fetcher.
export const isChallengeError=e=>e?.code==='SOURCE_BLOCKED';
