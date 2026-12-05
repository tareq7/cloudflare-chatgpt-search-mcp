import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {TOOL_NAMES,ALL_TOOL_NAMES} from '../src/catalog.js';
import {TOOL_SCHEMA} from '../src/generated/tool-schema.js';
import {TOOL_OUTPUT_SCHEMAS} from '../src/output-schema.js';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const sorted=xs=>[...xs].sort();
// Counts that describe the public catalog, written as "<n> tools", "<n> public tools",
// "<n> registered tool contracts" or "All <n> advertised tools". "32 queued" style
// queue depths never match because a tool noun must follow the number.
const catalogCounts=text=>[...text.matchAll(/\b(\d+)\s+(?:public\s+|registered\s+|advertised\s+)?tools?\b/g)].map(m=>Number(m[1]));
test('catalog, generated schema and output schemas expose the same tool names',()=>{
 // The generated schema covers every tool; /mcp/schema returns the subset a deployment lists.
 assert.deepEqual(sorted(TOOL_SCHEMA.map(t=>t.name)),sorted(ALL_TOOL_NAMES));
 assert.deepEqual(sorted(Object.keys(TOOL_OUTPUT_SCHEMAS)),sorted(ALL_TOOL_NAMES));
 assert.equal(new Set(ALL_TOOL_NAMES).size,ALL_TOOL_NAMES.length);
 for(const name of TOOL_NAMES)assert.ok(ALL_TOOL_NAMES.includes(name),name);
 for(const t of TOOL_SCHEMA){assert.ok(t.inputSchema,t.name+' input schema');assert.ok(t.outputSchema,t.name+' output schema');}
});
// A documented count is either the core list (TOOL_PROFILE core, the default)
// or every tool (TOOL_PROFILE full with every provider configured).
test('documented tool counts match a profile size',()=>{
 const sizes=[TOOL_NAMES.length,ALL_TOOL_NAMES.length];
 for(const file of ['README.md','docs/release-acceptance.md']){
  const counts=catalogCounts(read(file));
  assert.ok(counts.length>0,file+' states the tool count');
  for(const n of counts)assert.ok(sizes.includes(n),file+' says '+n+' tools; the profiles list '+sizes.join(' or '));
 }
 assert.ok(catalogCounts(read('README.md')).includes(TOOL_NAMES.length),'README states the default count');
});
test('README documents every catalog tool and the skill allows exactly the full catalog',()=>{
 const readme=read('README.md');
 for(const name of ALL_TOOL_NAMES)assert.match(readme,new RegExp('\\b'+name+'\\b'),name+' is missing from README');
 const skill=read('skills/cloudflare-search-mcp/SKILL.md');
 const allowed=skill.match(/allowed-tools:\r?\n([\s\S]*?)\r?\n---/)[1].split(/\r?\n/).map(l=>l.replace(/^\s*-\s*/,'').trim()).filter(Boolean);
 // Every catalog tool: production may run TOOL_PROFILE=full.
 assert.deepEqual(sorted(allowed),sorted(ALL_TOOL_NAMES));
});
