import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { modulesLocation } from './dependency-cache.mjs';

export function artifactTargets(root, home) {
  return [
    ...['.', 'apps/server', 'web'].map(relative => modulesLocation(root, relative).target),
    ...['server/dist', 'server/package.json', 'server/node_modules', 'web/out', 'web/node_modules']
      .map(relative => path.join(home, 'build', relative)),
  ];
}

function exists(file) {
  try { lstatSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function journal(home) {
  return path.join(home, 'build', '.artifact-transaction.json');
}

function save(file, state) {
  writeFileSync(file + '.tmp', JSON.stringify(state), { mode: 0o600 });
  renameSync(file + '.tmp', file);
}

function validate(root, home, state) {
  const allowed = new Set(artifactTargets(root, home));
  if (state.root !== root || !Array.isArray(state.entries) ||
      !['building', 'ready', 'committed'].includes(state.phase) ||
      state.entries.some(item => !allowed.has(item.target) || typeof item.existed !== 'boolean'))
    throw new Error('部署恢复记录与当前工作区或缓存目录不一致');
}

function cleanup(home, state, commit) {
  for (const item of state.entries.slice().reverse()) {
    const backup = item.target + '.fate-rollback';
    if (commit) rmSync(backup, { recursive: true, force: true });
    else if (exists(backup)) {
      rmSync(item.target, { recursive: true, force: true });
      renameSync(backup, item.target);
    } else if (!item.existed) rmSync(item.target, { recursive: true, force: true });
  }
  rmSync(journal(home));
}

export function readArtifactTransaction(home) {
  const file = journal(home);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
}

export function finishArtifactTransaction(root, home, token, commit) {
  const state = readArtifactTransaction(home);
  if (!state) return;
  validate(root, home, state);
  if (state.token !== token) throw new Error('部署操作与待确认的构建记录不一致');
  if (commit && state.phase !== 'ready' && state.phase !== 'committed') throw new Error('构建尚未就绪');
  if (commit && state.phase !== 'committed') {
    state.phase = 'committed';
    save(journal(home), state);
  }
  cleanup(home, state, commit || state.phase === 'committed');
}

export function recoverArtifactTransaction(root, home, token, command) {
  const state = readArtifactTransaction(home);
  if (!state) return;
  validate(root, home, state);
  if (state.phase === 'committed' || !state.token)
    return cleanup(home, state, state.phase === 'committed');
  if (command !== 'run' || state.token !== token || state.phase !== 'ready')
    throw new Error('有一笔本地更新等待确认，请先完成或恢复该更新');
}

export function beginArtifactTransaction(root, home, token = '') {
  const file = journal(home);
  if (exists(file)) throw new Error('有一笔未完成的构建');
  mkdirSync(path.dirname(file), { recursive: true });
  const state = { root, token, phase: 'building', entries: [] };
  const allowed = new Set(artifactTargets(root, home));
  save(file, state);
  return {
    preserve(target, keep = false) {
      if (!allowed.has(target)) throw new Error('构建目标不在受管理目录内');
      if (state.entries.some(item => item.target === target)) return;
      // A stable symlink already points at the managed cache and needs no copy.
      if (keep && exists(target) && lstatSync(target).isSymbolicLink()) return;
      const backup = target + '.fate-rollback';
      if (exists(backup)) throw new Error('发现未登记的构建备份：' + backup);
      const existed = exists(target);
      state.entries.push({ target, existed });
      save(file, state);
      if (existed) renameSync(target, backup);
    },
    ready() {
      state.phase = 'ready';
      save(file, state);
      if (!token) finishArtifactTransaction(root, home, token, true);
    },
    rollback() { finishArtifactTransaction(root, home, token, false); },
  };
}
