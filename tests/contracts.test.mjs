import test from 'node:test';
import assert from 'node:assert/strict';
import {jsonResult,errorResult,createServer} from '../src/server.js';
test('MCP text and structured payloads are identical',()=>{const value={results:[{url:'https://example.com'}]};const out=jsonResult(value);assert.deepEqual(out.structuredContent,value);assert.deepEqual(JSON.parse(out.content[0].text),value);});
test('typed MCP failures preserve a stable code',()=>{const out=errorResult(Object.assign(new Error('Time limit'),{code:'DEADLINE_EXCEEDED'}));assert.equal(out.structuredContent.code,'DEADLINE_EXCEEDED');assert.equal(out.isError,true);});
test('MCP response byte limit returns controlled failure',()=>{const out=jsonResult({content:'x'.repeat(140000)});assert.equal(out.isError,true);assert.equal(out.structuredContent.code,'RESPONSE_TOO_LARGE');});
