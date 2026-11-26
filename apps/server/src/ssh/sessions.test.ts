import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import ssh2, { type AuthenticationType, type Prompt } from 'ssh2';
import { SshSession } from './sessions.js';
import type { Profile, SshProfiles } from './profiles.js';

const hostKey = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
}).privateKey;
const password = 'local-only-fixture-password';

async function fixture(t: TestContext, method: 'password' | 'keyboard-interactive', prompts: Prompt[] = []) {
  const attempted: AuthenticationType[] = [];
  const responses: string[][] = [];
  const host = new ssh2.Server({ hostKeys: [hostKey] }, client => {
    client.on('error', () => {});
    client.on('authentication', ctx => {
      attempted.push(ctx.method);
      if (ctx.method === 'password' && method === 'password') {
        responses.push([ctx.password]);
        if (ctx.password === password) ctx.accept();
        else ctx.reject([method]);
      } else if (ctx.method === 'keyboard-interactive' && method === 'keyboard-interactive') {
        ctx.prompt(prompts, answers => {
          responses.push(answers);
          if (answers.length === 1 && answers[0] === password) ctx.accept();
          else ctx.reject([method]);
        });
      } else ctx.reject([method]);
    });
    client.on('ready', () => client.on('session', accept => {
      const shell = accept();
      shell.on('pty', acceptPty => acceptPty?.());
      shell.on('shell', acceptShell => {
        acceptShell().write('local shell');
      });
    }));
  });
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  const address = host.address();
  assert.ok(address && typeof address !== 'string');
  let pin: string | null = null;
  const profile: Profile = { id: 'fixture', revision: '1', host: '127.0.0.1', port: address.port, name: 'fixture',
    username: 'fixture', credential: null, auth_type: null, host_key: null };
  const profiles = {
    async checkRevision() { return { ...profile, host_key: pin }; },
    async trust(_profile: Profile, fingerprint: string) { pin = fingerprint; },
  } as unknown as SshProfiles;
  const connection = new SshSession(profile, { login: 'test', tab: 'test', expiresAt: Date.now() + 10_000 }, profiles, () => {});
  t.after(async () => { connection.end(); await new Promise<void>(resolve => host.close(() => resolve())); });
  return { connection, attempted, responses };
}

async function waitFor(connection: SshSession, status: SshSession['status']) {
  for (let i = 0; i < 100; i++) {
    if (connection.status === status) return;
    if (connection.status === 'error') assert.fail(connection.error);
    await delay(30);
  }
  assert.fail(`Expected ${status}, found ${connection.status}`);
}

for (const method of ['password', 'keyboard-interactive'] as const) {
  test(`accepts a verified SSH host's ${method} password authentication`, { timeout: 10_000 }, async t => {
    const { connection, attempted, responses } = await fixture(t, method, [{ prompt: 'Password: ', echo: false }]);
    connection.start({ type: 'password', password }, false);
    await waitFor(connection, 'verify_host');
    assert.deepEqual(attempted, []);
    await connection.confirm(connection.fingerprint!);
    await waitFor(connection, 'ready');
    assert.deepEqual(attempted, ['none', method]);
    assert.deepEqual(responses, [[password]]);
  });
}

test('does not send the stored password to an unrecognized verification prompt', { timeout: 10_000 }, async t => {
  const { connection, responses } = await fixture(t, 'keyboard-interactive', [{ prompt: 'Verification code: ', echo: false }]);
  connection.start({ type: 'password', password }, false);
  await waitFor(connection, 'verify_host');
  await connection.confirm(connection.fingerprint!);
  await waitFor(connection, 'error');
  assert.match(connection.error!, /交互式验证/);
  assert.deepEqual(responses, []);
});

test('makes one password attempt and reports rejection without retrying', { timeout: 10_000 }, async t => {
  const { connection, attempted, responses } = await fixture(t, 'password');
  connection.start({ type: 'password', password: 'wrong fixture password' }, false);
  await waitFor(connection, 'verify_host');
  await connection.confirm(connection.fingerprint!);
  await waitFor(connection, 'error');
  assert.match(connection.error!, /拒绝 SSH 认证/);
  assert.deepEqual(attempted, ['none', 'password']);
  assert.equal(responses.length, 1);
});
