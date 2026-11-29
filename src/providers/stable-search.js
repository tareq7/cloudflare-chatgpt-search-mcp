import {searchSerpapi} from './serpapi.js';
import {searchTavily} from './tavily.js';
import {filterRelevant} from '../search/relevance.js';
const fallbackCodes=new Set(['PROVIDER_TIMEOUT','PROVIDER_UNAVAILABLE','PROVIDER_INVALID_RESPONSE','PROVIDER_RATE_LIMITED','PROVIDER_COOLDOWN','QUOTA_EXHAUSTED']);
function fallbackQuery(args){if(args.mode!=='technical')return args.query;let changed=false;return args.query.replace(/"[^"]*"|[^\s"]+/g,token=>{if(changed||! /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$/.test(token))return token;changed=true;return '"'+token+'"';});}
export async function searchStable(env,args,fetcher=globalThis.fetch){
 const candidateArgs={...args,limit:Math.max(10,Math.min(20,args.limit||10))};
 const qualify=output=>{const filtered=filterRelevant(output.results,args);return{...output,results:filtered.results,quality:{...output.quality,top_score:null,average_top3:null,score_status:filtered.results.length?'unscored':'no_results',kept:filtered.results.length,rejected_relevance:filtered.rejected,duplicates:filtered.duplicates,policy:filtered.policy,...(filtered.news_window_days?{news_window_days:filtered.news_window_days}:{})},...(!filtered.results.length?{status:'insufficient_results'}:{}),...(args.mode==='supplier'?{supplier_identity:'unknown',supplier_identity_note:'Discovery links do not verify factory status, local stock, or distributor authorization.'}:{})};};
 let primary,primaryError;
 try{primary=qualify(await searchSerpapi(env,candidateArgs,fetcher));if(primary.results.length)return primary;}
 catch(error){if(!fallbackCodes.has(error?.code))throw error;primaryError=error;}
 if(env.TAVILY_ENABLED!=='1'||env.TAVILY_FREE_ACCOUNT_CONFIRMED!=='1'||!env.TAVILY_API_KEY){if(primaryError)throw primaryError;return primary;}
 const fallback=qualify(await searchTavily(env,{...candidateArgs,query:fallbackQuery(args)},fetcher));
 return{...fallback,query:args.query,search_queries:[...new Set([...(primary?.search_queries||[]),...fallback.search_queries])],fallbacks_attempted:['tavily-basic'],fallbacks_used:fallback.results.length?['tavily-basic']:[],primary_status:primaryError?.code||(primary?.quality.rejected_relevance?'NO_RELEVANT_RESULTS':'NO_ALLOWED_RESULTS'),...(primary?{primary_quality:primary.quality}:{})};
}
