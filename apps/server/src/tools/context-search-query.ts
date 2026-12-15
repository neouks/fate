/** Explicit discovery vocabulary, not a classifier of evidence or conclusions. */
export const SEARCH_TOPICS={
 weak_password:['弱口令','弱密码','默认口令','默认密码','weak password','default password','password guessing','密码字典'],
 file_upload:['文件上传','上传文件','file upload','upload validation','multipart'],
 command_execution:['命令执行','命令注入','command execution','command injection','rce'],
 deserialization:['反序列化','deserialization','deserialize'],
 sql_injection:['sql注入','sql 注入','sql injection','sqli'],
 xss:['跨站脚本','cross-site scripting','xss'],
 authorization:['越权','权限绕过','authorization bypass','idor','访问控制'],
} as const;
export type SearchTopic=keyof typeof SEARCH_TOPICS;
export type SearchMatch='literal'|'related';
export const contextQueryProperties={
 match:{type:'string',enum:['literal','related'],description:'默认 literal 精确字面短语；related 按空格分词并扩展已知漏洞方向别名（不是语义推断）。相关结果需读取证据核对，不代表结论相同。'},
 topic:{type:'string',enum:Object.keys(SEARCH_TOPICS),description:'可选，按漏洞方向的中英文别名检索，与 q、asset_id、类型和状态取交集；不推断测试结果。'},
 observation_type:{type:'string',enum:['observed','inferred','negative','unknown'],description:'可选，按记录中显式 observation_type 筛选；unknown 表示未登记。结论仍需读取 scope 核对。'},
};
export function contextQueryGroups(args:{q?:string;match?:SearchMatch;topic?:SearchTopic;observation_type?:string}):string[][]{
 if(args.match!==undefined&&!['literal','related'].includes(args.match))throw new Error('未知文本匹配方式');
 if(args.topic!==undefined&&!Object.hasOwn(SEARCH_TOPICS,args.topic))throw new Error('未知漏洞方向');
 if(args.observation_type!==undefined&&!['observed','inferred','negative','unknown'].includes(args.observation_type))throw new Error('未知事实观察类型');
 const q=args.q?.trim().toLowerCase()??'',groups:string[][]=[];
 if(q){
  if(args.match!=='related')groups.push([q]);
  else {
   const aliases=Object.entries(SEARCH_TOPICS).find(([key,terms])=>key===q||(terms as readonly string[]).includes(q));
   if(aliases)groups.push([...aliases[1]]);
   else for(const term of q.split(/\s+/)){
    const matched=Object.entries(SEARCH_TOPICS).find(([key,terms])=>key===term||(terms as readonly string[]).includes(term));
    groups.push(matched?[...matched[1]]:[term]);
   }
  }
 }
 if(args.topic)groups.push([...SEARCH_TOPICS[args.topic]]);
 if(groups.length>8)throw new Error('related 最多 8 组关键词，请缩小查询');
 return groups;
}

// An old index entry is never proof of ownership. Check the live finding
// and graph for both the match and the excerpt selected for display.
export const READABLE_DOCUMENT=`(d.source_key='node' OR EXISTS (
  SELECT 1 FROM findings f JOIN tasks t ON t.id=f.task_id
  JOIN exploration_nodes indexed ON indexed.id=f.node_id AND indexed.exploration_id=t.exploration_id
  WHERE f.node_id=d.node_id AND d.source_key='finding:'||f.id
    AND indexed.kind='finding' AND t.deleted_at IS NULL AND t.exploration_id=$1
))`;

/** Groups AND, alternatives OR. Exact substring verification prevents n-gram false positives.
 * The GIN predicate is independent of graph JSON; authorization is always applied to joined nodes.
 */
export const CONTEXT_SEARCH_MATCHES=`search_matches AS MATERIALIZED (
 SELECT d.node_id FROM jsonb_array_elements($10::jsonb) WITH ORDINALITY g(terms,group_id)
 CROSS JOIN LATERAL jsonb_array_elements_text(g.terms) term(value)
 JOIN context_search_documents d ON d.grams @> context_search_grams(term.value)
  AND position(term.value in lower(d.body))>0
 JOIN exploration_nodes scoped ON scoped.id=d.node_id AND scoped.exploration_id=$1
 WHERE ($7::bigint[] IS NULL OR EXISTS(SELECT 1 FROM exploration_context_assets a WHERE a.node_id=d.node_id AND a.asset_id=ANY($7)))
  AND ${READABLE_DOCUMENT} AND exploration_node_readable($1,d.node_id)
 GROUP BY d.node_id HAVING count(DISTINCT g.group_id)=jsonb_array_length($10::jsonb)
)`;
