// Stage all outputs before publication. On a synchronous publication failure,
// restore the previous files. Individual renames are atomic; multiple paths
// cannot be made crash-atomic without a generation pointer or journal.
import {renameSync,rmSync,writeFileSync,existsSync,lstatSync,copyFileSync,constants} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const toPath=target=>target instanceof URL?fileURLToPath(target):String(target);
const tempFor=path=>path+'.'+process.pid+'.'+randomBytes(6).toString('hex')+'.tmp';
export function writeFileAtomic(target,data){writeFilesAtomic([[target,data]]);}
export function writeFilesAtomic(entries){
 const staged=[],published=[];
 try{
  for(const [target,data] of entries){
   const path=toPath(target),temp=tempFor(path),backup=tempFor(path),exists=existsSync(path);
   if(exists&&!lstatSync(path).isFile())throw new Error('Output must be a regular file: '+path);
   const item={path,temp,backup,exists};staged.push(item);
   writeFileSync(temp,data,{flag:'wx'});
   if(exists)copyFileSync(path,backup,constants.COPYFILE_EXCL);
  }
  for(const item of staged){renameSync(item.temp,item.path);published.push(item);}
 }catch(error){
  const rollback=[];
  for(const item of published.reverse())try{if(item.exists)renameSync(item.backup,item.path);else rmSync(item.path,{force:true});}catch(e){rollback.push(e);}
  if(rollback.length)throw new AggregateError([error,...rollback],'Publication and rollback failed; inspect backup files');
  for(const item of staged){rmSync(item.temp,{force:true});rmSync(item.backup,{force:true});}
  throw error;
 }
 for(const item of staged){rmSync(item.temp,{force:true});rmSync(item.backup,{force:true});}
}
