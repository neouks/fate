"""Serialized deployment; never replace containers before their images are ready."""
import os
import json
from collections import deque
from contextlib import contextmanager
from pathlib import Path
import subprocess
import sys
import time


@contextmanager
def deployment_lock(file):
    file.parent.mkdir(parents=True, exist_ok=True)
    with file.open('a+b') as stream:
        if stream.tell() == 0:
            stream.write(b'\0')
            stream.flush()
        stream.seek(0)
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            raise RuntimeError('已有 Docker 部署正在进行，请等待完成后重试。') from error
        try:
            yield
        finally:
            stream.seek(0)
            if os.name == 'nt':
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)


def legacy_install(root, dotenv, env=None):
    if not (Path(root) / 'docker-compose.all-in-one.yml').exists():
        return True
    if not Path(dotenv).exists():
        return False
    configured = any(line.strip().startswith('POSTGRES_PASSWORD=') and
                     line.partition('=')[2].strip().strip("\"'")
                     for line in Path(dotenv).read_text(encoding='utf-8-sig').splitlines())
    if not configured:
        return False
    try:
        result = subprocess.run(['docker', 'compose', '--project-directory', str(root),
                                 '--env-file', str(dotenv), '-f', str(Path(root) / 'docker-compose.yml'),
                                 'config', '--format', 'json'], cwd=root, env=env,
                                check=True, capture_output=True, text=True, timeout=30)
        volume = json.loads(result.stdout)['volumes']['pgdata']['name']
        volumes = subprocess.run(['docker', 'volume', 'ls', '-q'], cwd=root, env=env,
                                 check=True, capture_output=True, text=True, timeout=30).stdout.splitlines()
        return volume in volumes
    except (OSError, subprocess.SubprocessError, ValueError, KeyError):
        # Unknown is never permission to switch an existing installation to an empty DB.
        return True


def normalize_platform(value):
    parts = value.split('/')
    if len(parts) >= 2:
        parts[1] = {'x86_64': 'amd64', 'aarch64': 'arm64'}.get(parts[1], parts[1])
    return '/'.join(parts[:2])


def can_build_image(root, image):
    if not (root / 'apps/server/src/index.ts').is_file():
        return False
    # An earlier Docker update can leave a newer image tag pinned in .env.
    prefix = 'ghcr.io/neouks/fate:v'
    if not image.startswith(prefix):
        return True
    manifest = json.loads((root / 'apps/server/package.json').read_text(encoding='utf-8'))
    return image == prefix + manifest['version']


def pull_image(command, root, env):
    """Stream Compose output and keep the final diagnostic for failed pulls."""
    tail = deque(maxlen=8)
    with subprocess.Popen(command, cwd=root, env=env, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, text=True, encoding='utf-8',
                          errors='replace') as process:
        try:
            for line in process.stdout:
                print(line, file=sys.stderr, end='', flush=True)
                if line.strip():
                    tail.append(line.rstrip())
            status = process.wait()
        except BaseException:
            process.kill()
            raise
    if status:
        return '\n'.join([f'Docker 退出码 {status}。', *tail])
    return None


def deploy(root, dotenv=None, env=None):
    root = Path(root).resolve()
    env = dict(os.environ if env is None else env)
    dotenv = Path(dotenv or root / '.env').resolve()
    with deployment_lock(dotenv.parent / '.fate-docker-deployment.lock'):
        return _deploy(root, dotenv, env)


def _deploy(root, dotenv, env):
    def docker(*args, timeout=30, check=True, **options):
        return subprocess.run(['docker', *args], cwd=root, env=env, check=check, timeout=timeout, **options)

    try:
        info = json.loads(docker('info', '--format', '{{json .}}', capture_output=True, text=True).stdout)
        host_platform = normalize_platform(info['OSType'] + '/' + info['Architecture'])
    except (OSError, subprocess.SubprocessError, ValueError, KeyError) as error:
        raise RuntimeError('Docker 引擎未就绪，请启动 Docker Desktop 或 Docker 服务后重试。') from error
    if not host_platform.startswith('linux/'):
        raise RuntimeError('Fate 镜像需要 Linux 容器，请将 Docker Desktop 切换到 Linux containers。')

    legacy = legacy_install(root, dotenv, env) or bool(env.get('POSTGRES_PASSWORD'))
    filename = 'docker-compose.yml' if legacy else 'docker-compose.all-in-one.yml'
    compose = ['compose', '--project-directory', str(root)]
    if dotenv.exists():
        compose += ['--env-file', str(dotenv)]
    compose += ['-f', str(root / filename)]
    platform = root / ('compose.platform.yaml' if legacy else 'compose.all-in-one.platform.yaml')
    if platform.exists():
        compose += ['-f', str(platform)]

    def run(*args, **options):
        return docker(*compose, *args, **options)

    run('version')
    config = json.loads(run('config', '--format', 'json', capture_output=True, text=True).stdout)
    services = config['services']
    if 'fate' not in services:
        raise RuntimeError('Compose 配置缺少 fate 服务。')
    if legacy:
        print('检测到原有数据库配置，继续使用原 PostgreSQL 服务和数据卷。', flush=True)

    def image_check_error(image, expected):
        result = docker('image', 'inspect', image, check=False, capture_output=True, text=True)
        if result.returncode:
            return result.stderr.strip() or f'Docker 镜像检查退出码 {result.returncode}。'
        metadata = json.loads(result.stdout)[0]
        actual = normalize_platform(metadata['Os'] + '/' + metadata['Architecture'])
        if actual != normalize_platform(expected):
            return f'本地镜像的平台是 {actual}，部署要求 {expected}。'
        return None

    offline = env.get('FATE_DOCKER_OFFLINE', '').lower() in ('1', 'true', 'yes')
    if not offline:
        print('拉取期间会显示 Docker 进度，可按 Ctrl+C 取消。', flush=True)

    # Pull each service independently: an unavailable PostgreSQL image cannot be
    # masked by a successful Fate fallback. No container is replaced until all exist.
    for name, service in services.items():
        image = service.get('image')
        if not image:
            raise RuntimeError(f'服务 {name} 缺少镜像名称。')
        expected = service.get('platform') or env.get('DOCKER_DEFAULT_PLATFORM') or host_platform
        print(f'正在准备 {name} 镜像：{image}（{expected}）…', flush=True)
        pull_error = None
        for attempt in range(0 if offline else 2):
            pull_error = pull_image(['docker', *compose, 'pull', name], root, env)
            if pull_error is None:
                break
            if attempt == 0:
                print('拉取失败，2 秒后重试一次…', flush=True)
                time.sleep(2)
        check_error = image_check_error(image, expected)
        if check_error is None:
            if pull_error or offline:
                print(f'复用本机架构匹配的镜像 {image}。', flush=True)
            continue
        failure = f'服务 {name} 的镜像 {image}（{expected}）准备失败。'
        if pull_error:
            failure += f'\n镜像拉取失败。\n{pull_error}'
        if (not offline and env.get('FATE_DOCKER_UPDATE') != '1' and name == 'fate' and
                can_build_image(root, image)):
            print('正在尝试用当前源码构建镜像…', flush=True)
            try:
                docker('build', '--platform', expected, '-f', str(root / 'packaging/docker/Dockerfile'),
                       '-t', image, str(root), timeout=1800)
            except (OSError, subprocess.SubprocessError) as error:
                raise RuntimeError(f'{failure}\n源码构建失败。{error}\n当前容器和数据卷尚未替换。') from error
            check_error = image_check_error(image, expected)
            if check_error is None:
                continue
        if offline:
            failure += '\n当前为离线模式。'
        raise RuntimeError(f'{failure}\n本地镜像检查失败。\n{check_error}\n当前容器和数据卷尚未替换。')

    try:
        run('up', '--no-build', '--pull', 'never', '-d', '--wait', '--wait-timeout', '240', timeout=300)
        endpoints = run('port', 'fate', '8787', capture_output=True, text=True).stdout.strip().splitlines()
        if not endpoints:
            raise RuntimeError('服务未提供 Web 端口映射，请检查 Compose 配置。')
    except (subprocess.SubprocessError, RuntimeError) as error:
        # Status is safe to show; leave full application logs to the operator rather
        # than dumping possibly sensitive task/tool output into deployment logs.
        try:
            run('ps', '--all', timeout=15, check=False)
        except (OSError, subprocess.SubprocessError):
            pass
        print('服务未通过就绪检查。容器和数据卷已保留，不会自动清库或回退数据库。', flush=True)
        print('请用相同 Compose 配置执行 logs --tail 80 fate，检查原因后重新运行部署。', flush=True)
        raise RuntimeError('Docker 部署未就绪，不能视为启动成功。') from error
    endpoint = endpoints[0]
    if endpoint.startswith('0.0.0.0:'):
        endpoint = '127.0.0.1:' + endpoint.rsplit(':', 1)[1]
    elif endpoint.startswith('[::]:'):
        endpoint = 'localhost:' + endpoint.rsplit(':', 1)[1]
    print(f'Fate 已启动：http://{endpoint}/（首次访问设置登录密码和模型）')
