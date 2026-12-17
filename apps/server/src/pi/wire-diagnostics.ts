import { createHash, randomBytes, createHmac } from 'node:crypto';
import {TOOL_OUTLINE_HEADER} from './tool-generation.js';
import {toolSamplingDiagnostics} from './tool-sampling.js';

export const observeWireRequest = Symbol('observe final provider payload');
export type WireObserver = (payload: unknown) => void;

// Hashes are comparable inside this process. An ephemeral key prevents
// testing guessed prompt fragments against stored diagnostic records.
const processKey = randomBytes(32);
type Segment = { size: number; hash: string; role?: string };

function segment(value: unknown): Segment {
  const json = JSON.stringify(value) ?? '';
  return {
    size: Buffer.byteLength(json),
    hash: createHmac('sha256', processKey).update(json).digest('hex'),
    ...(value&&typeof value==='object'&&'role' in value&&['system','developer','user','assistant','tool'].includes(String(value.role))?{role:String(value.role)}:{}),
  };
}

function compare(current: Segment[], previous: Segment[] = []) {
  let shared = 0;
  let sharedBytes = 0;
  for (const item of current) {
    if (item.hash !== previous[shared]?.hash) break;
    shared++;
    sharedBytes += item.size;
  }
  const hash = createHash('sha256');
  for (const item of current) hash.update(item.hash);
  return {
    blocks: current.length,
    block_bytes: current.reduce((sum, item) => sum + item.size, 0),
    shared_blocks: shared,
    shared_block_bytes: sharedBytes,
    fingerprint: hash.digest('hex'),
    relation: !previous.length ? (current.length ? 'new' : 'unchanged') : shared === previous.length
      ? (current.length === previous.length ? 'unchanged' : 'appended') : shared === current.length ? 'shortened' : 'changed',
    ...(previous.length&&shared<previous.length?{first_changed_block:shared,previous_role:previous[shared]?.role??null,current_role:current[shared]?.role??null}:{}),
  };
}

/** Measures exact equal leading blocks within each region. Provider token
 * framing is private, so these bytes are not a cache-hit estimate. */
export function createWireDiagnostics() {
  let prior: { system: Segment[]; tools: Segment[]; messages: Segment[] } | undefined;
  return (payload: unknown) => {
    if (!payload || typeof payload !== 'object') return undefined;
    const body = payload as Record<string, unknown>;
    const input = body.messages ?? body.input;
    const messages = Array.isArray(input) ? input : input == null ? [] : [input];
    const system = [body.system, body.instructions].filter(value => value !== undefined);
    let start = 0;
    while (start < messages.length && ['system', 'developer'].includes(messages[start]?.role)) {
      system.push(messages[start++]);
    }
    const current = {
      system: system.map(segment),
      tools: Array.isArray(body.tools) ? body.tools.map(segment) : [],
      messages: messages.slice(start).map(segment),
    };
    let toolResultBytes=0,reasoningBytes=0,toolResults=0,unpairedToolResults=0;
    const calls = new Set<string>();
    for(const message of messages){
      if(message?.role==='assistant'&&Array.isArray(message.tool_calls)) {
        for(const call of message.tool_calls)if(typeof call?.id==='string')calls.add(call.id);
      }
      if(message?.role==='tool') {
        toolResults++;
        toolResultBytes+=Buffer.byteLength(JSON.stringify(message.content)??'');
        if(typeof message.tool_call_id!=='string'||!calls.delete(message.tool_call_id))unpairedToolResults++;
      }
      if(typeof message?.reasoning_content==='string')reasoningBytes+=Buffer.byteLength(message.reasoning_content);
    }
    const result = {
      version: 3,
      compared_to_previous: prior !== undefined,
      system: compare(current.system, prior?.system),
      tools: compare(current.tools, prior?.tools),
      messages: compare(current.messages, prior?.messages),
      payload_bytes: Buffer.byteLength(JSON.stringify(body)),
      max_output_tokens: body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens ?? null,
      tool_constraints:{
        ...toolSamplingDiagnostics(body),
        field_guides:Array.isArray(body.tools)?body.tools.filter(tool=>{
          const text=(tool?.function??tool)?.description;
          return typeof text==='string'&&text.includes(TOOL_OUTLINE_HEADER);
        }).length:0,
        parallel_disabled_requested:body.parallel_tool_calls===false||
          (body.tool_choice as {disable_parallel_tool_use?:boolean}|undefined)?.disable_parallel_tool_use===true,
      },
      tool_result_bytes: toolResultBytes,
      ...(Array.isArray(body.messages)?{tool_result_blocks:toolResults,unpaired_tool_result_blocks:unpairedToolResults}:{}),
      reasoning_replay_bytes: reasoningBytes,
    };
    prior = current;
    return result;
  };
}

/** Track exact adjacent requests in a PI session, including across runner restore.
 * All keys and block digests are process local. A bounded TTL limits memory. */
export function createWireSessionIndex(maxSessions = 64, ttlMs = 10 * 60_000) {
  const sessions = new Map<string, { at: number; observe: ReturnType<typeof createWireDiagnostics> }>();
  return (identity: readonly (string | number | undefined)[], payload: unknown) => {
    const key = JSON.stringify(identity);
    const now = Date.now();
    const prior = sessions.get(key);
    sessions.delete(key);
    const observe = prior && now - prior.at <= ttlMs ? prior.observe : createWireDiagnostics();
    const result = observe(payload);
    if (result && result.messages.blocks <= 4096 && result.tools.blocks <= 512) sessions.set(key, {at: now, observe});
    while (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value!);
    return result;
  };
}
