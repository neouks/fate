import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import test from 'node:test';
import Fastify from 'fastify';
import type {Database} from '../../db/index.js';
import {registerCustomToolRoutes} from './custom-tools.js';

test('custom tool settings accept 30 minutes and HTTP testing applies the configured deadline to the body', async t => {
  const server = createServer((request, response) => {
    if (request.url === '/stall') response.write('partial');
    else response.end('ok');
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const saved: Array<{timeout_ms: number}> = [];
  const db = {
    platform: () => ({getSetting: async () => null}),
    query: async (_sql: string, values: unknown[]) => {
      saved.push(JSON.parse(String(values[6])));
      return {rows: [{key: values[0]}]};
    },
  } as unknown as Database;
  const app = Fastify().decorate('db', db);
  t.after(() => app.close());
  registerCustomToolRoutes(app);

  const create = (exec: Record<string, unknown>) => app.inject({
    method: 'POST', url: '/api/tools/custom', payload: {key: 'fixture', kind: 'http', exec},
  });
  assert.equal((await create({url})).statusCode, 201);
  assert.equal(saved[0]?.timeout_ms, 1_800_000);
  assert.equal((await create({url, timeout_ms: 1_800_001})).statusCode, 400);
  assert.equal(saved.length, 1);

  const run = (exec: Record<string, unknown>) => app.inject({
    method: 'POST', url: '/api/tools/custom/test', payload: {kind: 'http', exec},
  });
  assert.equal((await run({url, timeout_ms: 1_800_000})).json().output, 'HTTP 200 OK\nok');
  const stalled = (await run({url: url + '/stall', timeout_ms: 100})).json();
  assert.equal(stalled.is_error, true);
  assert.match(stalled.output, /timeout|timed out/i);
  assert.ok(stalled.duration_ms < 5_000, 'The deadline should cover waiting for the rest of the body');
});
