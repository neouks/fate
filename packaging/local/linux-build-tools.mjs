import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

function hasExecutable(command, env) {
  if (!command) return false;
  const locations = command.includes('/')
    ? [command]
    : (env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(path.delimiter).map(dir => path.join(dir, command));
  return locations.some(file => {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

function hasBuildCommand(value, env) {
  if (hasExecutable(value, env)) return true;
  // Make accepts compiler commands with a wrapper or flags.
  const executable = /^(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(value.trim());
  return !!executable && hasExecutable(executable[1] ?? executable[2] ?? executable[3], env);
}

const systemDirectories = ['/usr/sbin', '/usr/bin', '/sbin', '/bin'];
const systemEnv = { PATH: systemDirectories.join(':') };
const compilerPackages = ['gcc', 'gcc-c++', 'make', 'python3'];
const aptRetry = ['-o', 'Acquire::Retries=2'];
const packageCommands = [
  ['apt-get', [
    ['update', ...aptRetry],
    ['install', ...aptRetry, '-y', '--no-install-recommends', 'build-essential', 'python3'],
  ]],
  ['dnf', [['install', '-y', ...compilerPackages]]],
  ['yum', [['install', '-y', ...compilerPackages]]],
  ['apk', [['add', '--no-cache', 'build-base', 'python3']]],
  ['zypper', [['--non-interactive', 'install', 'gcc', 'gcc-c++', 'make', 'python3']]],
  ['pacman', [['-S', '--needed', '--noconfirm', 'base-devel', 'python']]],
];

function systemExecutable(name) {
  // Privileged commands should never resolve through the project or npm PATH.
  return systemDirectories.map(dir => path.join(dir, name)).find(file => hasExecutable(file, systemEnv));
}

function missingBuildTools(env) {
  const make = env.MAKE || 'make';
  const cc = env.CC_target || env.CC || 'cc';
  const cxx = env.CXX_target || env.CXX || 'g++';
  const python = env.NODE_GYP_FORCE_PYTHON
    ? [env.NODE_GYP_FORCE_PYTHON]
    : [env.npm_config_python, env.PYTHON, 'python3', 'python'];
  const missing = [];
  if (!hasBuildCommand(make, env)) missing.push(env.MAKE ? 'MAKE 指定的命令' : 'make');
  if (!hasBuildCommand(cc, env)) missing.push(env.CC_target || env.CC ? 'CC 指定的 C 编译器' : 'cc');
  if (!hasBuildCommand(cxx, env)) missing.push(env.CXX_target || env.CXX ? 'CXX 指定的 C++ 编译器' : 'g++');
  if (!python.some(command => hasExecutable(command, env))) missing.push('Python 3');
  return missing;
}

/** The locked node-pty release builds from source on Linux. A verified cache
 * never reaches this step. */
export async function ensureLinuxBuildTools(run, {
  platform = process.platform,
  env = process.env,
  uid = process.getuid?.(),
  interactive = !!process.stdin.isTTY,
  findSystem = systemExecutable,
} = {}) {
  if (platform !== 'linux') return;
  const missing = missingBuildTools(env);
  if (!missing.length) return;

  let manager;
  let packages;
  for (const entry of packageCommands) {
    manager = findSystem(entry[0]);
    if (manager) {
      packages = entry;
      break;
    }
  }
  const detail = `Linux 编译 node-pty 缺少 ${missing.join('、')}`;
  if (!packages) throw new Error(`${detail}。没有找到受支持的系统包管理器，无法自动安装编译依赖。`);
  const sudo = uid === 0 ? undefined : findSystem('sudo');
  if (uid !== 0 && !sudo) throw new Error(`${detail}。自动安装需要管理员权限，当前没有 sudo。请用管理员账户重新运行部署。`);

  console.log(`${detail}，正在通过 ${packages[0]} 安装系统编译依赖…`);
  // In a terminal sudo must remain attached so it can use the password prompt.
  const interactiveSudo = !!sudo && interactive;
  try {
    for (const args of packages[1]) {
      const command = sudo ?? manager;
      const parameters = sudo ? [...(interactive ? [] : ['-n']), '--', manager, ...args] : args;
      await run(command, parameters, '/', systemEnv, '系统编译依赖安装进行中', { detached: !interactiveSudo });
    }
  } catch (error) {
    if (error.code === 'ABORT_ERR') throw error;
    const hint = sudo ? '请核对 sudo 权限或包管理器的错误。' : '请检查包管理器的错误。';
    throw new Error(`通过 ${packages[0]} 安装系统编译依赖失败。${hint} ${error.message}`, { cause: error });
  }
  const remaining = missingBuildTools(env);
  if (remaining.length) throw new Error(`系统包安装完成后仍找不到 ${remaining.join('、')}。请检查当前 PATH 和编译器配置。`);
}
