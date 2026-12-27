// Run from web with ts-node -P tsconfig.scripts.json tests/conversation-turns.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import {mergeConversationActivities, withLiveStreams, type StreamSnapshot} from '../src/lib/conversation-turns';
import type {Activity} from '../src/lib/types';

function message(seq: number, turn_id = String(seq)): Activity {
  return {seq, turn_id, worker: 'pi', kind: 'user', summary: String(seq), ts: new Date(Math.abs(seq) * 1000).toISOString()};
}

test('ordered appends preserve existing rows; earlier pages and replay use sequence order and last write', () => {
  const first = [message(2), message(3)];
  const next = mergeConversationActivities(first, [message(4)]);
  assert.equal(first.length, 2);
  assert.equal(next[0], first[0]);
  const update = {...message(2), summary: 'edited'};
  assert.deepEqual(mergeConversationActivities(next, [message(3), message(1), update]),
    [message(1), update, message(3), message(4)]);
});

test('only a non-steering user receipt confirms a pending send in the same turn', () => {
  const pending = message(-1, 'pending');
  const steering = {...message(2, 'pending'), metadata: {event_type: 'steering'}};
  const rows = mergeConversationActivities([pending], [steering, message(3)]);
  assert.deepEqual(rows, [pending, steering, message(3)]);
  const sent = message(4, 'pending');
  assert.deepEqual(mergeConversationActivities(rows, [sent]), [steering, message(3), sent]);
});

test('live streams occupy their timestamp position until the matching channel is finalized', () => {
  const records = [message(1), message(3)];
  const stream: StreamSnapshot = {
    turn_id:'1', worker:'pi', stream_id:'s', channel:'text', ts:message(2).ts,
    text:'partial', active:true, offset:0,
  };
  assert.equal(withLiveStreams(records, []), records);
  const live = withLiveStreams(records, [stream]);
  assert.deepEqual(live.map(row => row.summary), ['1', 'partial', '3']);
  const finalized = [records[0]!, {...live[1]!, seq:2, streaming:false}, records[1]!];
  assert.equal(withLiveStreams(finalized, [stream]), finalized);
  assert.equal(withLiveStreams(finalized, [{...stream,channel:'thinking'}]).length, 4);
});
