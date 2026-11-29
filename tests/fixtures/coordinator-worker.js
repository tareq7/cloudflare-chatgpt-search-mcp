import {SearchCoordinator as Coordinator} from '../../src/coordinator.js';
export class SearchCoordinator extends Coordinator {
 seedClaims(rows){for(const [key,expires]of rows)this.ctx.storage.sql.exec('INSERT INTO operation_claims VALUES(?,?)',key,expires);return true;}
 claimKeys(){return this.ctx.storage.sql.exec('SELECT key FROM operation_claims ORDER BY key').toArray().map(x=>x.key);}
}
export default {async fetch(request,env){const {method,args,owner}=await request.json();if(!['reserve','finish','snapshot','readCache','writeCache','execute','seedClaims','claimKeys'].includes(method))return new Response('Forbidden',{status:403});const value=await env.SEARCH_COORDINATOR.getByName(owner)[method](...args);return Response.json(value);}};
