import {failure} from './http.js';
export class NetworkGate {
 constructor(limit=2,maxQueue=8){this.limit=limit;this.maxQueue=maxQueue;this.active=0;this.queue=[];}
 acquire(signal){
  if(signal.aborted)return Promise.reject(signal.reason);
  if(this.active<this.limit){this.active++;return Promise.resolve(this.releaseToken());}
  if(this.queue.length>=this.maxQueue)return Promise.reject(failure('BUSY','Network queue is full.'));
  return new Promise((resolve,reject)=>{
   const item={resolve,reject,signal};
   item.abort=()=>{const index=this.queue.indexOf(item);if(index>=0)this.queue.splice(index,1);reject(signal.reason);};
   signal.addEventListener('abort',item.abort,{once:true});this.queue.push(item);
  });
 }
 releaseToken(){let released=false;return()=>{if(released)return;released=true;this.active--;while(this.queue.length){const item=this.queue.shift();item.signal.removeEventListener('abort',item.abort);if(item.signal.aborted){item.reject(item.signal.reason);continue;}this.active++;item.resolve(this.releaseToken());break;}};}
}
