import assert from 'node:assert/strict';
import test from 'node:test';
import {classifyCustomToolCalls} from './custom-tool-usage.js';
import {nativeToolActivities} from './native-activity.js';
const catalog=[
 {key:'FileTool',registration_id:'reg-a',tool_path:'/tmp/My Tools/check.sh'},
 {key:'ArchiveTool',registration_id:'reg-b',tool_path:'/tmp/tool.jar'},
];
const count=(command:string,cwd='/tmp')=>classifyCustomToolCalls('bash',{command},catalog,cwd).map(r=>r.registration_id);
test('direct calls are identified independently of malformed arguments',()=>{
 assert.deepEqual(classifyCustomToolCalls('FileTool',null,catalog),[{registration_id:'reg-a',name:'FileTool',via:'direct'}]);
});
test('literal executable and interpreter paths count once per enclosing call',()=>{
 assert.deepEqual(count('"/tmp/My Tools/check.sh" --help'),['reg-a']);
 assert.deepEqual(count('bash "./My Tools/check.sh"'),['reg-a']);
 assert.deepEqual(count('cd /other && bash "./My Tools/check.sh"'),[]);
 assert.deepEqual(count('cd /tmp && bash "./My Tools/check.sh"'),['reg-a']);
 assert.deepEqual(count('java -Xmx256m -jar /tmp/tool.jar'),['reg-b']);
 assert.deepEqual(count('cd /tmp && java -jar /tmp/tool.jar > result; echo $?'),['reg-b']);
 assert.deepEqual(count('bash "/tmp/My Tools/check.sh"; bash "/tmp/My Tools/check.sh"; java -jar /tmp/tool.jar'),['reg-a','reg-b']);
 assert.deepEqual(classifyCustomToolCalls('shell_open',{command:'java -jar /tmp/tool.jar'},catalog).map(r=>r.registration_id),['reg-b']);
});
test('references, reading, comments, dynamic programs and terminal keystrokes do not invent executions',()=>{
 for(const command of ['echo "/tmp/My Tools/check.sh"','cat /tmp/tool.jar','ls /tmp/tool.jar','# java -jar /tmp/tool.jar','python -c "print(\'/tmp/tool.jar\')"','java -jar "$JAR"','bash <<EOF\njava -jar /tmp/tool.jar\nEOF'])assert.deepEqual(count(command),[],command);
 assert.deepEqual(classifyCustomToolCalls('shell_send',{text:'java -jar /tmp/tool.jar',submit:true},catalog),[]);
});
test('Windows literal paths use Windows identity rules',()=>{
 const tool={key:'WinTool',registration_id:'win',tool_path:'C:\\Tools\\Check.exe'};
 assert.equal(classifyCustomToolCalls('bash',{command:"'C:\\Tools\\Check.exe'"},[tool]).length,1);
 assert.equal(classifyCustomToolCalls('bash',{command:'bash "./Check.exe"'},[tool],'C:\\Tools').length,1);
});
test('native result recovery retains the original registration after a same-name recreation',()=>{
 const refs=classifyCustomToolCalls('FileTool',{},catalog);
 const activities=nativeToolActivities({role:'toolResult',toolCallId:'call',toolName:'FileTool',content:[]},
  {content:[{type:'toolCall',id:'call',name:'FileTool',arguments:{}}]},'runtime',1,refs);
 assert.deepEqual(activities[0]?.custom_tool_calls,refs);
 assert.equal(activities[0]?.native_event?.call_key,activities[1]?.native_event?.call_key);
});
