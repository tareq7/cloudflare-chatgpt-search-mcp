import test from 'node:test';
import assert from 'node:assert/strict';
import {initialState,addSources,nextAction} from '../src/research/session.js';

const query='IANA example domains reserved for documentation';
const official={url:'https://www.iana.org/domains/reserved',title:'IANA-managed Reserved Domains',content:'Example domains are reserved for documentation',semantic_rank_score:0.2};
const social={url:'https://www.facebook.com/fb-answers/iana-example-reserved-domain-special-use-domains',title:'IANA example domains reserved for documentation',semantic_rank_score:0.99};
const lookalike={url:'https://iana-support.com/docs',title:'IANA example domains reserved for documentation',semantic_rank_score:0.95};
function ready(args={}){const s=initialState({query,max_rounds:1,max_sources:2,min_domains:2,...args},0);s.searched.push({...s.planned_queries[0],checked_sources_at_search:0});return s;}
test('bounded research prefers relevant named authority over semantically higher ranked social and lookalike pages',()=>{
 const s=ready();addSources(s,[social,lookalike,official],s.planned_queries[0]);
 assert.equal(nextAction(s).url,official.url);
});
test('irrelevant authority does not displace relevant ordinary sources',()=>{
 const s=ready();addSources(s,[{...official,title:'Contact',content:'Office hours'},lookalike],s.planned_queries[0]);
 assert.equal(nextAction(s).url,lookalike.url);
});
test('full candidate pool admits a relevant named authority ahead of higher semantic scores',()=>{
 const s=ready();addSources(s,Array.from({length:48},(_,i)=>({url:'https://ordinary.example.org/'+i,title:'IANA example domains reserved for documentation',semantic_rank_score:0.9})),s.planned_queries[0]);
 addSources(s,[official],s.planned_queries[0]);assert.equal(s.sources.length,48);assert.equal(nextAction(s).url,official.url);
});
test('existing state with no stored priority still selects named authority from relevant title',()=>{
 const s=ready();s.sources=[{url:social.url,domain:'facebook.com',title:social.title,search_rank_score:0.99,checked:false},{url:official.url,domain:'iana.org',title:official.title,search_rank_score:0.2,checked:false}];assert.equal(nextAction(s).url,official.url);
});
