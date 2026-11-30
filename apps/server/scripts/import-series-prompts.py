"""Extract literal Go prompt constants without importing/executing upstream code.
Usage: python3 scripts/import-series-prompts.py /path/to/neouks/series
The snapshot is immutable; tool adaptations are kept in a separate manifest.
"""
import hashlib,json,re,subprocess,sys
from pathlib import Path
root=Path(sys.argv[1]);target=Path(__file__).resolve().parents[1]/'src/agent/fixtures/series-exact/upstream.json'
constants={}
for path in sorted((root/'agent').glob('*.go')):
 if path.name.endswith('_test.go'):continue
 text=path.read_text()
 for match in re.finditer(r'^const (\w+)\s*=\s*',text,re.M):
  start=match.end();pos=start;parts=[]
  while True:
   token=re.match(r'(`[^`]*`|"(?:\\.|[^"\\])*"|[A-Za-z_]\w*)',text[pos:],re.S)
   if not token:break
   value=token[0];parts.append(value);pos+=len(value)
   space=re.match(r'[ \t]*\+[ \t]*',text[pos:])
   if not space:break
   pos+=len(space[0])
  if parts:constants[match[1]]=(path.relative_to(root).as_posix(),text[start:pos],parts)
def evaluate(name):
 path,expr,parts=constants[name]
 return ''.join(p[1:-1].replace('\r','') if p.startswith('`') else json.loads(p) if p.startswith('"') else evaluate(p) for p in parts)
selected={
 'goals':'goalsDefaultTmpl','planner':'plannerDefaultTmpl','mainagent':'mainAgentDefaultTmpl','worker':'workerDefaultTmpl',
 'auto':'autoDefaultTmpl','pentest':'pentestDefaultTmpl','reporter':'ReporterDefaultPrompt','retester':'RetesterDefaultPrompt',
 'assistant':'DefaultAssistantPrompt','language':'chineseLanguagePrompt',
 'main_asset_tools':'mainAssetExecutionRule','planner_retrieval':'plannerRetrievalRule','checkpoint':'checkpointGuide',
 'worker_wrapup':'settleWrapUpPrompt','planner_wrapup':'plannerWrapUpDefault','mainagent_wrapup':'mainAgentWrapUpDefault',
 'generic_wrapup':'genericWrapUpDefault','worker_timeout':'workerTaskTimeoutDefault','planner_timeout':'plannerTaskTimeoutDefault',
}
entries={}
for key,symbol in selected.items():
 value=evaluate(symbol);path,expr,_=constants[symbol]
 entries[key]={'file':path,'symbol':symbol,'text':value,'sha256':hashlib.sha256(value.encode()).hexdigest()}
# Runtime additions that accompany the editable role bodies upstream.
blocks={
 'goals_tools':('agent/goals.go',r'sys \+= ("(?:\\.|[^"\\])*")'),
 'planner_tools':('agent/planner.go',r'body \+= ("\\n方向错误(?:\\.|[^"\\])*")'),
 'main_dispatch':('agent/mainagent.go',r'body \+= ("\\n主 Agent[^"\\]*(?:\\.[^"\\]*)*")'),
 'main_cancel':('agent/mainagent.go',r'body \+= ("\\n用户明确要求[^"\\]*(?:\\.[^"\\]*)*")'),
 'worker_result':('agent/worker.go',r'return body \+ ("(?:\\.|[^"\\])*") \+ workerTrafficBlock'),
 'worker_start':('agent/worker.go',r'sysBody \+= ("\\n\\n开始执行[^"\\]*(?:\\.[^"\\]*)*")'),
 'worker_traffic':('agent/worker.go',r'return ("\\n\\n流量回看[^"\\]*(?:\\.[^"\\]*)*")'),
}
for key,(path,pattern) in blocks.items():
 match=re.search(pattern,(root/path).read_text());assert match,key
 value=json.loads(match[1]);entries[key]={'file':path,'symbol':key,'text':value,'sha256':hashlib.sha256(value.encode()).hexdigest()}
for key,path,function,arg in [('worker_artifacts','agent/worker.go','workerArtifactSpec','runDir'),('task_artifacts','agent/worker.go','artifactSpec','dir'),('chat_artifacts','agent/chat.go','chatWorkDirSpec','workDir')]:
 text=(root/path).read_text();body=text[text.index('func '+function+'('):];match=re.search(r'return ("(?:\\.|[^"\\])*") \+ '+arg+r' \+ ("(?:\\.|[^"\\])*")',body)
 assert match,key
 value=json.loads(match[1])+'{{WorkDir}}'+json.loads(match[2]);entries[key]={'file':path,'symbol':function,'text':value,'sha256':hashlib.sha256(value.encode()).hexdigest()}
result={'repository' :'https://github.com/neouks/series','commit':subprocess.check_output(['git','-C',str(root),'rev-parse','HEAD'],text=True).strip(),'entries':entries}
target.write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n')
print(f'Extracted {len(entries)} original prompt bodies/blocks at {result["commit"]}')
