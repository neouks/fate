import type {ContextEvent, CustomMessageEntryDraft} from '@earendil-works/pi-coding-agent';

export const HOST_BOUNDARY_SNAPSHOT = 'host_boundary_snapshot_v1';
type Messages = ContextEvent['messages'];

/** Compare only the active PI projection: a compacted-away snapshot is not delivered context. */
export function boundarySnapshot(messages: Messages, state: string): CustomMessageEntryDraft | undefined {
  const previous = messages.findLast(message => message.role === 'custom' && message.customType === HOST_BOUNDARY_SNAPSHOT);
  if (previous?.role === 'custom' && (previous.details as {state?: string} | undefined)?.state === state) return;
  return {
    type: 'custom_message', customType: HOST_BOUNDARY_SNAPSHOT, display: false,
    content: '【宿主状态更新】以下完整快照替代此前宿主状态快照；空快照仅撤回此前快照内的提示及状态，不撤回用户消息或纠偏。操作约束与当前意图仍以请求前部的当前版本为准。\n' + (state || '（空）'),
    details: {state},
  };
}
