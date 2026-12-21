"""Serialized deployment; never replace containers before their images are ready."""
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from collections import deque
from contextlib import contextmanager
from ipaddress import ip_address
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit
from uuid import uuid4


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


def atomic_write(file, content):
    file.parent.mkdir(parents=True, exist_ok=True)
    staged = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=file.parent,
                                         prefix='.fate-', delete=False) as stream:
            staged = Path(stream.name)
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        if file.exists():
            staged.chmod(file.stat().st_mode & 0o777)
        staged.replace(file)
    finally:
        if staged:
            staged.unlink(missing_ok=True)


def pin_image(dotenv, image):
    lines = dotenv.read_text(encoding='utf-8-sig').splitlines() if dotenv.exists() else []
    lines = [line for line in lines if line.partition('=')[0].split() not in (['FATE_IMAGE'], ['export', 'FATE_IMAGE'])]
    atomic_write(dotenv, '\n'.join([*lines, f'FATE_IMAGE={image}']) + '\n')


def dsn_target(dsn):
    try:
        address = urlsplit(dsn)
        if address.scheme not in ('postgres', 'postgresql') or not address.hostname:
            raise ValueError()
        return [address.hostname, address.port or 5432, unquote(address.path.lstrip('/'))]
    except ValueError:
        raise RuntimeError('PostgreSQL 连接地址无效。') from None


def database_target(config, mode):
    if mode == 'embedded':
        fate_env = config['services']['fate'].get('environment', {})
        explicit = fate_env.get('FATE_PG_DSN') or fate_env.get('SERIES_PG_DSN')
        if explicit:
            raise RuntimeError('当前部署使用内置数据库，不能在原项目切换到外部数据库。')
        return None
    services = config['services']
    pg = services['postgres'].get('environment', {})
    explicit = services['fate'].get('environment', {}).get('FATE_PG_DSN')
    dsn = explicit or ('postgres://' + quote(pg['POSTGRES_USER'], safe='') + ':' +
                       quote(pg['POSTGRES_PASSWORD'], safe='') + '@postgres:5432/' +
                       quote(pg['POSTGRES_DB'], safe='') + '?sslmode=disable')
    return dsn, dsn_target(dsn)


def candidate_never_contacted_db(docker, candidate):
    if candidate['State']['Running'] or candidate['State'].get('Restarting'):
        return False
    if candidate['State']['StartedAt'].startswith('0001-'):
        return True
    labels = candidate['Config'].get('Labels') or {}
    if labels.get('io.fate.database-start-marker') != '1':
        return False
    with tempfile.TemporaryDirectory(prefix='fate-docker-check-') as folder:
        result = docker('cp', candidate['Id'] + ':/tmp/fate-db-contacted', folder,
                        check=False, capture_output=True, text=True)
        return result.returncode != 0 and 'Could not find the file /tmp/fate-db-contacted in container' in result.stderr


def check_web_ports(docker, service, current_id):
    ports = [port for port in service.get('ports', []) if
             port.get('target') == 8787 and port.get('protocol', 'tcp') == 'tcp']
    if not ports:
        raise RuntimeError('Compose 未映射 Fate 的 Web 端口 8787，当前容器尚未切换。')
    requested = []
    for port in ports:
        published = str(port.get('published') or '')
        if not published.isdecimal() or int(published) == 0:
            continue  # Docker will allocate a free port.
        host = port.get('host_ip') or '0.0.0.0'
        requested.append((int(published), ip_address(host.strip('[]'))))
    if not requested:
        return
    containers = docker('container', 'ls', '--quiet', '--no-trunc', capture_output=True, text=True).stdout.split()
    for container in containers:
        if container == current_id:
            continue
        result = docker('container', 'inspect', '--format', '{{json .NetworkSettings.Ports}}', container,
                        check=False, capture_output=True, text=True)
        if result.returncode:
            continue  # A container may have exited since the list was read. Docker also checks at bind time.
        for protocol, bindings in (json.loads(result.stdout) or {}).items():
            if not protocol.endswith('/tcp'):
                continue
            for binding in bindings or []:
                occupied = ip_address(binding['HostIp'] or '0.0.0.0')
                for number, host in requested:
                    overlaps = host.version == occupied.version and (host == occupied or host.is_unspecified or occupied.is_unspecified)
                    if int(binding['HostPort']) == number and overlaps:
                        raise RuntimeError(f'Fate Web 端口 {number} 已由 Docker 容器 {container[:12]} 占用，当前容器尚未切换。')


def container_identity(container):
    if container is None:
        return None
    return {'id': container['Id'], 'image': container['Image'], 'running': container['State']['Running'],
            'started_at': container['State']['StartedAt']}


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

    record_file = dotenv.with_name(dotenv.name + '.fate-docker.json')
    marker = record_file.with_name(record_file.name + '.pending')
    pending = json.loads(marker.read_text(encoding='utf-8')) if marker.exists() else None
    recovery_error = f'发现未确认的 Docker 切换，请先检查上一笔部署记录：{marker}'
    if pending is not None and (not isinstance(pending, dict) or pending.get('phase') not in ('prepared', 'verified') or
                                not isinstance(pending.get('binding'), dict)):
        raise RuntimeError(recovery_error)
    pinned = json.loads(record_file.read_text(encoding='utf-8')) if record_file.exists() else None
    installed_volumes = set(docker('volume', 'ls', '-q', capture_output=True, text=True).stdout.splitlines())
    compose_base = ['compose', '--project-directory', str(root)]
    if dotenv.exists():
        compose_base += ['--env-file', str(dotenv)]

    def configuration(mode, project=None, discovery=False):
        legacy = mode == 'postgres'
        filename = 'docker-compose.yml' if legacy else 'docker-compose.all-in-one.yml'
        args = compose_base + (['--project-name', project] if project else []) + ['-f', str(root / filename)]
        overlay = root / ('compose.platform.yaml' if legacy else 'compose.all-in-one.platform.yaml')
        if overlay.exists():
            args += ['-f', str(overlay)]
        configured_env = {**env, 'POSTGRES_PASSWORD': 'fate-config-discovery'} if discovery and legacy else env
        result = subprocess.run(['docker', *args, 'config', '--format', 'json'], cwd=root,
                                env=configured_env, text=True, capture_output=True, timeout=30)
        if result.returncode:
            # Rendered Compose diagnostics may contain credentials.
            raise RuntimeError(f'无法读取 {filename}，请检查文件及对应的环境配置。')
        config = json.loads(result.stdout)
        key = 'pgdata' if legacy else 'fate_data'
        volume = config['volumes'][key]['name']
        return args, config, volume

    modes = [mode for mode, file in (('postgres', 'docker-compose.yml'),
                                    ('embedded', 'docker-compose.all-in-one.yml')) if (root / file).is_file()]
    known_binding = pinned or (pending['binding'] if pending else None)
    if known_binding:
        mode = known_binding['mode']
        if mode not in modes or env.get('COMPOSE_PROJECT_NAME', known_binding['project']) != known_binding['project']:
            raise RuntimeError('Compose 项目或数据库模式与原部署不一致。')
        compose, config, volume = configuration(mode, known_binding['project'])
        if volume != known_binding['volume'] or (pinned and volume not in installed_volumes):
            raise RuntimeError('原部署数据卷缺失或配置发生变化，已停止部署以保留数据库绑定。')
    else:
        known = [mode for mode in modes if configuration(mode, discovery=True)[2] in installed_volumes]
        if len(known) > 1:
            raise RuntimeError('同时发现两种数据库模式的数据卷，无法自动确定现有部署。')
        mode = known[0] if known else ('embedded' if 'embedded' in modes else 'postgres')
        compose, config, volume = configuration(mode)

    legacy = mode == 'postgres'
    services = config['services']
    if 'fate' not in services or (legacy and 'postgres' not in services):
        raise RuntimeError('Compose 配置缺少部署所需的服务。')
    target = database_target(config, mode)
    record = {'mode': mode, 'project': config['name'], 'volume': volume, 'database': target[1] if target else None}
    if known_binding and record != known_binding:
        raise RuntimeError('数据库地址与原部署绑定不一致，已停止更新。')
    if target:
        env['FATE_PG_DSN'] = target[0]
        print('继续使用原 PostgreSQL 服务和数据卷。', flush=True)

    def run(*args, **options):
        return docker(*compose, *args, **options)

    def service_id(name):
        ids = run('ps', '--all', '--quiet', name, capture_output=True, text=True).stdout.split()
        if len(ids) > 1:
            raise RuntimeError(f'服务 {name} 有多个容器，无法安全切换。')
        return ids[0] if ids else None

    def inspect(container):
        return json.loads(docker('inspect', container, capture_output=True, text=True).stdout)[0]

    def verify_fate(version=None):
        probe = ('fetch("http://127.0.0.1:8787/api/health",{signal:AbortSignal.timeout(4000)})'
                 '.then(async r=>{const h=await r.json();'
                 'process.exit(r.ok&&h.status==="ok"&&(!process.argv[1]||h.version===process.argv[1])?0:1)})'
                 '.catch(()=>process.exit(1))')
        run('exec', '-T', 'fate', 'node', '-e', probe, version or '', timeout=15)
        endpoints = run('port', 'fate', '8787', capture_output=True, text=True).stdout.strip().splitlines()
        if not endpoints:
            raise RuntimeError('服务未提供 Web 端口映射，请检查 Compose 配置。')
        return endpoints[0]

    def confirm(image=None):
        atomic_write(record_file, json.dumps(record, ensure_ascii=False) + '\n')
        if image:
            pin_image(dotenv, image)

    def clear_marker(tag):
        marker.unlink(missing_ok=True)
        if tag and re.fullmatch(r'fate-local-rollback:[0-9a-f]{32}', tag):
            try:
                docker('image', 'rm', tag, check=False, capture_output=True)
            except (OSError, subprocess.SubprocessError):
                pass  # A retained local tag does not change the active deployment.

    app_id = service_id('fate')
    previous = inspect(app_id) if app_id else None
    previous_dsn = None
    if previous:
        previous_env = dict(value.split('=', 1) for value in previous['Config'].get('Env') or [] if '=' in value)
        previous_dsn = previous_env.get('FATE_PG_DSN') or previous_env.get('SERIES_PG_DSN')
        if previous_dsn and (not target or dsn_target(previous_dsn) != target[1]):
            raise RuntimeError('现有应用的数据库地址与候选配置不一致，已停止部署。')
    pg_id = service_id('postgres') if legacy else None
    if (previous or pg_id) and volume not in installed_volumes:
        raise RuntimeError('现有容器找不到原数据库卷，已停止部署。')
    owner = inspect(pg_id) if pg_id else (None if legacy else previous)
    if owner:
        destination = '/var/lib/postgresql/data' if legacy else '/data'
        if not any(mount.get('Name') == volume and mount['Destination'] == destination for mount in owner['Mounts']):
            raise RuntimeError('现有容器的数据库挂载与部署配置不一致。')

    if pending:
        if pending['binding'] != record:
            raise RuntimeError(recovery_error)
        identity = container_identity(previous)
        saved_candidate = pending.get('candidate') or {}
        same_candidate = identity and all(identity[key] == saved_candidate.get(key) for key in ('id', 'image'))
        if pending['phase'] == 'verified' and same_candidate and identity['running']:
            try:
                endpoint = verify_fate(pending.get('expected_version'))
                confirm(pending.get('image_to_pin'))
            except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                raise RuntimeError(recovery_error) from error
            clear_marker(pending.get('previous_image'))
            print('已补记上一笔通过就绪检查的 Docker 部署。', flush=True)
            if env.get('FATE_DOCKER_UPDATE') != '1' or env.get('FATE_IMAGE') == pending.get('image_to_pin'):
                return show_endpoint(endpoint)
        else:
            if pending['phase'] != 'prepared' or 'previous' not in pending or identity != pending['previous']:
                raise RuntimeError(recovery_error)
            clear_marker(pending.get('previous_image'))
            print('上一笔 Docker 部署未替换应用容器，正在重试。', flush=True)

    check_web_ports(docker, services['fate'], app_id)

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
        if name == 'postgres' and pg_id:
            continue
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

    rollback_tag = None
    keep_image = False
    verified = False
    if previous:
        rollback_tag = 'fate-local-rollback:' + uuid4().hex

    def start_fate():
        run('up', '--no-build', '--pull', 'never', '-d', '--wait', '--wait-timeout', '240',
            '--no-deps', 'fate', timeout=300)

    image_to_pin = env['FATE_IMAGE'] if env.get('FATE_DOCKER_UPDATE') == '1' else None
    expected = image_to_pin.rsplit(':v', 1)[-1] if image_to_pin else None
    transaction = {'phase': 'prepared', 'binding': record, 'previous': container_identity(previous),
                   'previous_image': rollback_tag, 'candidate_image': services['fate']['image'],
                   'image_to_pin': image_to_pin, 'expected_version': expected}
    try:
        atomic_write(marker, json.dumps(transaction, ensure_ascii=False) + '\n')
        keep_image = True
        if previous:
            docker('image', 'tag', previous['Image'], rollback_tag)
        if legacy:
            if pg_id:
                run('start', 'postgres')
            else:
                run('up', '--no-build', '--pull', 'never', '-d', '--wait', 'postgres', timeout=240)
        start_fate()
        candidate_id = service_id('fate')
        if not candidate_id:
            raise RuntimeError('Docker 未创建应用容器。')
        endpoint = verify_fate(expected)
        candidate = container_identity(inspect(candidate_id))
        if not candidate['running'] or service_id('fate') != candidate_id:
            raise RuntimeError('就绪检查期间应用容器发生变化，已取消确认。')
        transaction.update(phase='verified', candidate=candidate)
        atomic_write(marker, json.dumps(transaction, ensure_ascii=False) + '\n')
        verified = True
        confirm(image_to_pin)
        keep_image = False
    except BaseException as error:
        if not keep_image:
            raise
        if verified:
            raise RuntimeError(f'新容器已就绪，部署记录尚未保存。重新运行同一部署命令即可补记：{marker}') from error
        try:
            candidate_id = service_id('fate')
            if candidate_id and candidate_id == app_id:
                if not previous['State']['Running']:
                    run('stop', 'fate', timeout=110)
                keep_image = False
                raise RuntimeError('Docker 部署未就绪，原应用容器仍保留。') from error
            if candidate_id:
                run('stop', 'fate', timeout=110)
            if rollback_tag and candidate_id and not candidate_never_contacted_db(docker, inspect(candidate_id)):
                raise RuntimeError(f'新服务可能已接触数据库，已停止候选容器并保留数据卷和旧镜像 {rollback_tag}。'
                                   f'核对迁移兼容性后再恢复，部署记录：{marker}') from error
            if rollback_tag:
                env['FATE_IMAGE'] = rollback_tag
                if previous_dsn:
                    env['FATE_PG_DSN'] = previous_dsn
                ports = previous.get('HostConfig', {}).get('PortBindings', {}).get('8787/tcp') or []
                if len(ports) == 1 and ports[0].get('HostPort') and ports[0].get('HostIp'):
                    env['FATE_PORT'] = ports[0]['HostPort']
                    host = ports[0]['HostIp']
                    env['FATE_BIND'] = f'[{host}]' if ':' in host and not host.startswith('[') else host
                if previous['State']['Running']:
                    start_fate()
                    verify_fate()
                else:
                    run('up', '--no-build', '--no-start', '--pull', 'never', '--no-deps', 'fate', timeout=60)
        except (OSError, subprocess.SubprocessError) as recovery_error:
            raise RuntimeError(f'Docker 自动恢复未完成，已保留数据卷和切换记录：{marker}') from recovery_error
        keep_image = False
        detail = '已恢复原镜像与数据卷。' if rollback_tag else '候选应用未保留运行，已有数据卷已保留。'
        raise RuntimeError('Docker 部署未通过就绪检查。' + detail) from error
    finally:
        if not keep_image:
            clear_marker(rollback_tag)

    show_endpoint(endpoint)


def show_endpoint(endpoint):
    if endpoint.startswith('0.0.0.0:'):
        endpoint = '127.0.0.1:' + endpoint.rsplit(':', 1)[1]
    elif endpoint.startswith('[::]:'):
        endpoint = 'localhost:' + endpoint.rsplit(':', 1)[1]
    print(f'Fate 已启动：http://{endpoint}/（首次访问设置登录密码和模型）')


# New launchers persist the image while holding the deployment lock.
deploy.pins_image = True
