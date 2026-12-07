import {isCancellation} from './cancellation.js';
// Error metadata for codes that need a stable retry/health contract. Codes not
// listed here keep their existing behavior (no retry hint, counted as a tool
// failure). Every entry must name a code that exists in src (tests enforce it).
const entry=(retryable,errorClass,provider_health_failure,cacheable,description)=>Object.freeze({retryable,class:errorClass,provider_health_failure,cacheable,description});
export const ERROR_CATALOG=Object.freeze({
 SOURCE_ACCESS_RESTRICTED:entry(false,'origin_restriction',false,false,'The origin refused access with HTTP 401, 402, 403, 407 or 451. Retrying or reading through a third-party renderer would not lawfully obtain the content; the refusal is not a provider fault and is not cached.'),
 SOURCE_BLOCKED:entry(false,'source_challenge',false,false,'Extraction returned an access challenge instead of source text.'),
 NO_SOURCE_TEXT:entry(false,'source_content',false,false,'No readable original source text was returned.'),
 URL_BLOCKED:entry(false,'request_policy',false,false,'The URL is not a public HTTP(S) address.'),
 BUSY:entry(true,'admission',false,false,'Coordinator capacity is occupied; retry later.'),
 ADMISSION_TIMEOUT:entry(true,'admission',false,false,'The tool queue wait expired; retry when capacity is available.'),
 ADMISSION_RETRY:entry(true,'admission',false,false,'Admission changed during the request; retry the same request.'),
 PROVIDER_COOLDOWN:entry(true,'provider_cooldown',false,false,'The provider is cooling down after a rate limit; retry after the cooldown.'),
 PROVIDER_RECOVERING:entry(true,'provider_cooldown',false,false,'The provider is in a recovery probe window; retry shortly.'),
 CANCELLED:entry(true,'cancellation',false,false,'The caller cancelled the request; partial work is discarded and never cached.'),
});
export const errorMetadata=code=>Object.hasOwn(ERROR_CATALOG,code)?ERROR_CATALOG[code]:undefined;
// Unlisted codes preserve existing accounting: they count as tool failures.
export const countsAsToolHealthFailure=error=>!isCancellation(error)&&errorMetadata(error?.code)?.provider_health_failure!==false;
