import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import type { Database } from '../db/index.js';

export function sshError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

export type Credential = { type: 'password'; password: string } |
  { type: 'private_key'; private_key: string; passphrase?: string };

type ProfileInput = { name: string; host: string; port: number; username: string };
export type Profile = ProfileInput & {
  id: string;
  revision: string;
  host_key: string | null;
  auth_type: Credential['type'] | null;
  credential: string | null;
};

export function profileDto(profile: Profile) {
  const { id, name, host, port, username, host_key, auth_type } = profile;
  return { id, name, host, port, username, host_key, auth_type, has_credential: profile.credential !== null };
}

export function readProfileInput(value: unknown): ProfileInput {
  const input = (value ?? {}) as Partial<ProfileInput>;
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const host = typeof input.host === 'string' ? input.host.trim().toLowerCase().replace(/^\[([^\]]+)\]$/, '$1') : '';
  const username = typeof input.username === 'string' ? input.username.trim() : '';
  const port = input.port ?? 22;
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) throw sshError(400, '请输入有效的服务器名称');
  if (!host || host.length > 253 || (!isIP(host) && !host.replace(/\.$/, '').split('.').every(part => label.test(part)))) {
    throw sshError(400, '请输入主机名或 IP 地址');
  }
  if (!username || username.length > 128 || /[\s\x00-\x1f\x7f]/.test(username)) throw sshError(400, '请输入有效的 SSH 用户名');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw sshError(400, 'SSH 端口必须为 1–65535 的整数');
  return { name, host, username, port };
}

export function readCredential(value: unknown): Credential {
  const input = (value ?? {}) as Record<string, unknown>;
  if (input.type === 'password' && typeof input.password === 'string' && input.password.length > 0 && input.password.length <= 4096) {
    return { type: 'password', password: input.password };
  }
  if (input.type === 'private_key' && typeof input.private_key === 'string' && input.private_key.trim() && input.private_key.length <= 65536 &&
      (input.passphrase === undefined || typeof input.passphrase === 'string' && input.passphrase.length <= 4096)) {
    return { type: 'private_key', private_key: input.private_key.trim() + '\n', passphrase: input.passphrase as string | undefined };
  }
  throw sshError(400, '请输入有效的密码或私钥');
}

export class SshProfiles {
  private keyPromise?: Promise<Buffer>;
  constructor(private readonly db: Database, private readonly dataDir: string) {}

  async get(id: string) {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw sshError(404, '服务器不存在');
    const profile = (await this.db.query<Profile>('SELECT * FROM ssh_servers WHERE id=$1', [id])).rows[0];
    if (!profile) throw sshError(404, '服务器不存在');
    return profile;
  }

  async list() {
    return (await this.db.query<Profile>('SELECT * FROM ssh_servers ORDER BY name,id')).rows.map(profileDto);
  }

  async create(input: ProfileInput) {
    const row = await this.db.query<Profile>(`INSERT INTO ssh_servers(name,host,port,username)
      VALUES($1,$2,$3,$4) RETURNING *`, [input.name, input.host, input.port, input.username]);
    return profileDto(row.rows[0]!);
  }

  async update(id: string, input: ProfileInput) {
    const previous = await this.get(id);
    const addressChanged = previous.host !== input.host || previous.port !== input.port;
    const loginChanged = addressChanged || input.username !== previous.username;
    const updated = await this.db.query<Profile>(`UPDATE ssh_servers SET name=$2, host=$3, port=$4, username=$5,
      revision=CASE WHEN $6 THEN gen_random_uuid() ELSE revision END,
      credential=CASE WHEN $6 THEN NULL ELSE credential END,
      auth_type=CASE WHEN $6 THEN NULL ELSE auth_type END,
      host_key=CASE WHEN $7 THEN NULL ELSE host_key END
      WHERE id=$1 AND revision=$8 RETURNING *`, [id, input.name, input.host, input.port, input.username, loginChanged, addressChanged, previous.revision]);
    if (!updated.rows[0]) throw sshError(409, '连接配置已变化，请刷新后重试');
    return { profile: profileDto(updated.rows[0]), loginChanged };
  }

  async reset(id: string, resetHost: boolean) {
    await this.get(id);
    const updated = await this.db.query<Profile>(`UPDATE ssh_servers SET revision=gen_random_uuid(), credential=NULL,
      auth_type=NULL, host_key=CASE WHEN $2 THEN NULL ELSE host_key END WHERE id=$1 RETURNING *`, [id, resetHost]);
    if (!updated.rows[0]) throw sshError(404, '服务器不存在');
    return profileDto(updated.rows[0]);
  }

  async delete(id: string) {
    await this.get(id);
    await this.db.query('DELETE FROM ssh_servers WHERE id=$1', [id]);
  }

  async checkRevision(profile: Profile) {
    const current = await this.get(profile.id);
    if (current.revision !== profile.revision) throw sshError(409, '连接配置已变化，请重新连接');
    return current;
  }

  async trust(profile: Profile, fingerprint: string) {
    const result = await this.db.query(`UPDATE ssh_servers SET host_key=$3 WHERE id=$1 AND revision=$2
      AND (host_key IS NULL OR host_key=$3)`, [profile.id, profile.revision, fingerprint]);
    if (!result.rowCount) throw sshError(409, '主机指纹或连接配置已变化，请重新连接');
  }

  private async loadKey() {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const file = join(this.dataDir, 'ssh-credentials.key');
    let key: Buffer;
    try { key = await readFile(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const temp = `${file}.${randomUUID()}.tmp`;
      await writeFile(temp, randomBytes(32), { flag: 'wx', mode: 0o600 });
      try { await link(temp, file); }
      catch (linkError) { if ((linkError as NodeJS.ErrnoException).code !== 'EEXIST') throw linkError; }
      finally { await unlink(temp); }
      key = await readFile(file);
    }
    if (key.length !== 32) throw new Error('Invalid SSH credential key');
    return key;
  }

  private key() {
    return this.keyPromise ??= this.loadKey().catch(error => { this.keyPromise = undefined; throw error; });
  }

  async recall(profile: Profile): Promise<Credential> {
    if (!profile.credential) throw sshError(400, '该服务器尚未保存 SSH 凭据');
    try {
      const data = Buffer.from(profile.credential, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', await this.key(), data.subarray(0, 12));
      decipher.setAAD(Buffer.from(`${profile.id}:${profile.revision}`));
      decipher.setAuthTag(data.subarray(12, 28));
      const decoded = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
      return readCredential(JSON.parse(decoded.toString('utf8')));
    } catch { throw sshError(409, '无法解密已保存的凭据，请重新输入'); }
  }

  async remember(profile: Profile, credential: Credential) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', await this.key(), nonce);
    cipher.setAAD(Buffer.from(`${profile.id}:${profile.revision}`));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(credential), 'utf8'), cipher.final()]);
    const sealed = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64');
    const update = await this.db.query('UPDATE ssh_servers SET credential=$3,auth_type=$4 WHERE id=$1 AND revision=$2',
      [profile.id, profile.revision, sealed, credential.type]);
    if (!update.rowCount) throw sshError(409, '连接配置已变化，凭据未保存');
  }
}
