// Write generated benchmark artifacts so an interrupted run never leaves a
// half-written file: each file is written to a temporary file in the same
// directory and renamed over the target (rename is atomic on one filesystem).
import {renameSync,rmSync,writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const toPath=target=>target instanceof URL?fileURLToPath(target):String(target);
const tempFor=path=>path+'.'+process.pid+'.'+randomBytes(6).toString('hex')+'.tmp';

export function writeFileAtomic(target,data){writeFilesAtomic([[target,data]]);}

// Several files that belong together (the fixture splits and their provenance):
// every temporary file is written before any target is replaced, so a failed
// write leaves all targets as they were.
export function writeFilesAtomic(entries){
 const staged=[];
 try{
  for(const [target,data] of entries){const path=toPath(target),temp=tempFor(path);writeFileSync(temp,data,{flag:'wx'});staged.push([temp,path]);}
 }catch(e){for(const [temp] of staged)rmSync(temp,{force:true});throw e;}
 for(const [temp,path] of staged)renameSync(temp,path);
}
