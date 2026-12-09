import assert from 'node:assert/strict';
import test from 'node:test';
import {mcpAccess} from './mcp-access.js';

test('MCP grants deny by default, preserve exclusions, and distinguish future tools',()=>{
 const all=mcpAccess([{mcp_tool_name:'',enabled:true}]);
 assert.equal(all.scope,'all');
 assert.equal(all.bound('newly_discovered'),true);
 assert.equal(mcpAccess([]).bound('newly_discovered'),false);
 const partial=mcpAccess([{mcp_tool_name:'',enabled:true},{mcp_tool_name:'excluded',enabled:false}]);
 assert.equal(partial.scope,'partial');
 assert.equal(partial.bound('excluded'),false);
 assert.equal(partial.bound('newly_discovered'),true);
 const selected=mcpAccess([{mcp_tool_name:'chosen',enabled:true}]);
 assert.equal(selected.scope,'partial');
 assert.equal(selected.bound('chosen'),true);
 assert.equal(selected.bound('newly_discovered'),false);
 const blocked=mcpAccess([{mcp_tool_name:'',enabled:false},{mcp_tool_name:'chosen',enabled:true}]);
 assert.equal(blocked.scope,'none');
 assert.equal(blocked.bound('chosen'),false);
});
