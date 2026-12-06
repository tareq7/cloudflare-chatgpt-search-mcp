// Registrable domains from the Public Suffix List, for labeling the real
// source-choice set. The list is downloaded once at a pinned commit, checked
// against its SHA-256 and cached; nothing in src/ is used, so the labels do not
// depend on the code the benchmark measures.
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {domainToASCII} from 'node:url';

export const PSL_COMMIT='e371ced15b1b762f8665f8c7e966cf57f8eb9819';
export const PSL_URL='https://raw.githubusercontent.com/publicsuffix/list/'+PSL_COMMIT+'/public_suffix_list.dat';
export const PSL_SHA256='2cdbffb9b19f1839aee821fda8762d00aae96184158ccbc0609bb73a4efdf531';

export async function loadPublicSuffixList({cacheDir=join(tmpdir(),'source-choice-real-cache')}={}){
 const file=join(cacheDir,'public_suffix_list-'+PSL_COMMIT+'.dat');
 if(!existsSync(file)){
  const response=await fetch(PSL_URL);
  if(!response.ok)throw new Error('Public Suffix List download failed: HTTP '+response.status);
  const bytes=Buffer.from(await response.arrayBuffer());
  const digest=createHash('sha256').update(bytes).digest('hex');
  if(digest!==PSL_SHA256)throw new Error('Public Suffix List digest mismatch: '+digest);
  mkdirSync(cacheDir,{recursive:true});
  const partial=file+'.'+process.pid+'.partial';
  writeFileSync(partial,bytes,{flag:'wx'});renameSync(partial,file);
 }
 const text=readFileSync(file,'utf8');
 if(createHash('sha256').update(text).digest('hex')!==PSL_SHA256)throw new Error('Cached Public Suffix List does not match its digest: '+file);
 return parseSuffixList(text);
}

// Both the ICANN and the private section, as browsers use them for site boundaries.
export function parseSuffixList(text){
 const rules=new Set(),wildcards=new Set(),exceptions=new Set();
 for(const raw of text.split('\n')){
  const line=raw.trim().split(/\s/)[0];
  if(!line||line.startsWith('//'))continue;
  if(line.startsWith('!'))exceptions.add(domainToASCII(line.slice(1)));
  else if(line.startsWith('*.'))wildcards.add(domainToASCII(line.slice(2)));
  else rules.add(domainToASCII(line));
 }
 return {rules,wildcards,exceptions};
}

// Public suffix + one label (RFC-style algorithm from publicsuffix.org/list).
// Returns null for IP addresses and for hosts that are themselves a public suffix.
export function registrableDomain(host,list){
 const h=String(host||'').toLowerCase().replace(/\.$/,'');
 if(!h||/^[\d.]+$/.test(h)||h.includes(':'))return null;
 const labels=h.split('.');
 let suffixLength=1;
 for(let i=0;i<labels.length;i++){
  const candidate=labels.slice(i).join('.'),parent=labels.slice(i+1).join('.');
  if(list.exceptions.has(candidate)){suffixLength=labels.length-i-1;break;}
  if(list.rules.has(candidate)||(parent&&list.wildcards.has(parent))){suffixLength=labels.length-i;break;}
 }
 if(labels.length<=suffixLength)return null;
 return labels.slice(labels.length-suffixLength-1).join('.');
}

export function registrableDomainOfUrl(url,list){
 const host=new URL(url).hostname;
 return registrableDomain(host,list)||host.toLowerCase();
}
