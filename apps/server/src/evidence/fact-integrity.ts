import {normalizeWritebackScope,writebackScopeSchema,type WritebackScope} from '../tools/writeback-scope.js';

export const EVIDENCE_INTERPRETATION = 'confirmed 仅表示报告已保存，不代表宿主核实其语义。结论仅适用于 scope.tested 和 limitations；not_tested 仍为未知。推断、未知、摘要或索引不能单独证明不存在。';
export const EVIDENCE_SUMMARY_RULE = '保留观察类型、已测范围、身份及请求条件、限制和未测范围。不得将局部失败、拒绝或未观察到泛化为全局不可用或不存在。无法完整保留条件时只保留原文引用并标记需要重读，不输出无条件结论。摘要不是新增事实，不能代替原始证据。';
export const factScopeSchema = {
  ...writebackScopeSchema,
  description:'必填结论适用范围。三个字段均需非空；不知道时明确写未知，不得猜测或把计划当实测。',
  properties:{
    ...writebackScopeSchema.properties,
    not_tested:{...writebackScopeSchema.properties.not_tested,minLength:1,pattern:'\\S'},
    limitations:{...writebackScopeSchema.properties.limitations,minLength:1,pattern:'\\S'},
  },
  required:['tested','not_tested','limitations'],
};
export type ObservationType = 'observed'|'negative'|'inferred'|'unknown';
export function validateFactIntegrity(input:{evidence?:unknown;scope?:unknown;observation_type?:unknown}) {
  if(typeof input.evidence!=='string'||!input.evidence.trim())throw new Error('事实必须提供非空 evidence 原文；没有证据不能写成已确认事实');
  if(!['observed','negative','inferred','unknown'].includes(String(input.observation_type)))
    throw new Error('事实必须明确 observation_type：observed、negative、inferred 或 unknown');
  const scope=normalizeWritebackScope(input.scope);
  if(!scope?.tested||!scope.not_tested||!scope.limitations)
    throw new Error('事实必须提供 scope.tested、scope.not_tested、scope.limitations；身份或条件未知时如实写未知，未测不能写成已否定');
  return {scope:scope as Required<WritebackScope>,observation_type:input.observation_type as ObservationType};
}

/** Report presence alone cannot justify a terminal negative decision. */
export function assertScopedDecisionEvidence(kind:string,payload:Record<string,unknown>):void {
  if(kind==='fact'){
    const {observation_type}=validateFactIntegrity(payload);
    if(observation_type==='inferred'||observation_type==='unknown')
      throw new Error('推断或未知事实不能单独作为关闭依据；需读取有明确条件的原始观察');
  }else{
    const scope=normalizeWritebackScope(payload.scope);
    if(typeof payload.evidence!=='string'||!payload.evidence.trim()||!scope?.tested||!scope.not_tested||!scope.limitations)
      throw new Error('关闭依据必须包含原始 evidence 和完整 scope.tested/not_tested/limitations');
  }
}

/** Small indexes must not display a claim without its conditional context.
 * Preview fields are explicitly incomplete; originals remain addressable by ref/version. */
export function evidenceScopePreview(scope:unknown,observation:unknown) {
  const source=scope&&typeof scope==='object'&&!Array.isArray(scope)?scope as Record<string,unknown>:{};
  const fields=['tested','not_tested','limitations'] as const;
  const missing=fields.filter(k=>typeof source[k]!=='string'||!String(source[k]).trim());
  const truncated=fields.filter(k=>typeof source[k]==='string'&&Array.from(source[k] as string).length>180);
  return {
    observation_type:['observed','negative','inferred','unknown'].includes(String(observation))?observation:'unknown',
    scope_preview:Object.fromEntries(fields.filter(k=>typeof source[k]==='string').map(k=>[k,Array.from(source[k] as string).slice(0,180).join('')])),
    scope_status:missing.length?'incomplete':'reported',
    ...(missing.length?{scope_missing:missing}:{}),...(truncated.length?{scope_truncated:truncated}:{}),
    requires_evidence_read:true,semantic_verified:false,
  };
}
