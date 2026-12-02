import test from 'node:test';
import assert from 'node:assert/strict';
import {challengeReason,assertNotChallenge,challengeFromMarkup,challengeFromBytes} from '../src/providers/challenge-pages.js';

// Unit coverage for the challenge detector added by the PR69 reconciliation.
test('challengeReason recognizes bot walls structurally and ignores real articles',()=>{
 const positives=[
  {title:'Just a moment...',content:'Checking your browser before accessing example.com.'},
  {title:'Attention Required! | Cloudflare',content:'Sorry, you have been blocked. Cloudflare Ray ID: 1'},
  {title:'Access Denied',content:'You don\'t have permission to access this server. Reference #18.'},
  {title:'',content:'Verify you are human by completing the security check before proceeding.'},
  {title:'Pardon Our Interruption',content:'As you were browsing something about your browser made us think you were a bot.'},
  {title:'Anything',content:'Real looking text',headers:new Headers({'cf-mitigated':'challenge'})}
 ];
 for(const p of positives)assert.ok(challengeReason(p,p.headers),JSON.stringify(p).slice(0,60));
 const long='Storage latency is the delay between a request and its response. '.repeat(60);
 const negatives=[
  {title:'Just a moment: captcha history',content:long+' Verify you are human. Cloudflare managed challenge.'},
  {title:'Quarterly report',content:'Revenue grew 12 percent. Customers can verify they are human users in settings.'.repeat(1)},
  {title:'Access control design',content:'Role based access control restricts what each user may do.'},
  {title:'',content:''},null,'text'
 ];
 for(const p of negatives)assert.equal(challengeReason(p),null,JSON.stringify(p)?.slice(0,60));
});
test('assertNotChallenge types the failure SOURCE_BLOCKED and carries the origin status',()=>{
 const page={title:'Just a moment...',content:'Checking your browser. Enable JavaScript and cookies to continue.'};
 assert.throws(()=>assertNotChallenge(page,{status:503}),e=>e.code==='SOURCE_BLOCKED'&&e.status===503&&!!e.reason);
 assert.throws(()=>assertNotChallenge(page),e=>e.code==='SOURCE_BLOCKED'&&e.status===undefined);
 const ok={title:'Doc',content:'Fine'};assert.equal(assertNotChallenge(ok),ok);
});
test('challenge detection works on raw markup and bytes, and never flags a PDF',()=>{
 assert.ok(challengeFromMarkup('<html><head><title>Just a moment...</title></head><body><script>var a=1;</script><p>Checking your browser before accessing the site.</p></body></html>'));
 assert.equal(challengeFromMarkup('<html><head><title>Docs</title></head><body><p>Hello</p></body></html>'),null);
 assert.ok(challengeFromBytes(new TextEncoder().encode('<title>Attention Required! | Cloudflare</title><p>Sorry, you have been blocked</p>')));
 assert.equal(challengeFromBytes(new TextEncoder().encode('%PDF-1.4\n<title>Just a moment...</title>')),null);
});

