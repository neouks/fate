"""Exercise the real image: fresh startup, persistence, shutdown and DB failure."""
import json
from pathlib import Path
import subprocess
import sys
import time
import uuid
import urllib.request

image = sys.argv[1] if len(sys.argv) > 1 else 'fate:all-in-one-dev'
name = 'fate-smoke-' + uuid.uuid4().hex[:10]
volume = name + '-data'
network = name + '-net'
external_db = name + '-postgres'
skill_volume = name + '-skills'

def docker(*args):
    return subprocess.check_output(['docker', *args], text=True).strip()

def wait_ready():
    deadline = time.monotonic() + 240
    while time.monotonic() < deadline:
        state = json.loads(docker('inspect', '--format', '{{json .State}}', name))
        if not state['Running']:
            raise RuntimeError('容器提前退出：' + docker('logs', name))
        if state.get('Health', {}).get('Status') == 'healthy':
            endpoint = docker('port', name, '8787/tcp').splitlines()[0]
            with urllib.request.urlopen('http://' + endpoint + '/api/health', timeout=5) as response:
                assert json.load(response)['status'] == 'ok'
            with urllib.request.urlopen('http://' + endpoint + '/setup/', timeout=5) as response:
                assert response.status == 200
            return
        time.sleep(1)
    raise RuntimeError('容器未按时就绪：' + docker('logs', name))

def launch():
    docker('run', '-d', '--name', name, '--stop-timeout', '90', '-p', '127.0.0.1::8787',
           '-v', volume + ':/data', image)
    wait_ready()

def sql(query):
    return docker('exec', '-u', 'postgres', name, 'psql', '-U', 'fate', '-d', 'fate', '-tAc', query)

try:
    docker('volume', 'create', volume)
    launch()
    assert sql('SHOW listen_addresses') == '127.0.0.1'
    assert sql('SELECT count(*) FROM dictionaries') == '9'
    assert sql('SELECT count(*) FROM dictionary_entries') == '8956'
    assert sql('SELECT count(*) FROM dictionary_categories') == '2'
    docker('cp', str(Path(__file__).with_name('browser-smoke.mjs')), name + ':/tmp/browser-smoke.mjs')
    # Disconnect external networking: startup and real browser calls must use bundled dependencies.
    docker('network', 'disconnect', 'bridge', name)
    try:
        print(docker('exec', name, 'node', '/tmp/browser-smoke.mjs'), flush=True)
    finally:
        docker('network', 'connect', 'bridge', name)
    sql("UPDATE dictionary_entries SET value='user preserved edit' WHERE id=(SELECT min(id) FROM dictionary_entries)")
    sql('DELETE FROM dictionaries WHERE id=(SELECT max(id) FROM dictionaries)')
    assert docker('exec', name, 'sh', '-c', 'find /data/skills -name SKILL.md | head -1')
    docker('exec', name, 'node', '-e', "require('/app/apps/server/node_modules/node-pty').spawn('bash',['-lc','exit 0'],{name:'xterm'}).onExit(e=>process.exit(e.exitCode))")
    sql("CREATE TABLE docker_persistence_probe(value text); INSERT INTO docker_persistence_probe VALUES ('kept')")
    docker('exec', name, 'sh', '-c', 'echo preserved > /data/app/smoke-file')
    docker('stop', name)
    assert docker('inspect', '--format', '{{.State.ExitCode}}', name) == '0'
    docker('rm', name)
    launch()
    assert sql('SELECT value FROM docker_persistence_probe') == 'kept'
    assert sql('SELECT count(*) FROM dictionaries') == '8'
    assert sql("SELECT count(*) FROM dictionary_entries WHERE value='user preserved edit'") == '1'
    assert docker('exec', name, 'cat', '/data/app/smoke-file') == 'preserved'
    # A dead database must not leave a seemingly healthy application running.
    # Container exit may terminate the exec process after pg_ctl successfully stops the DB.
    subprocess.run(['docker', 'exec', '-u', 'postgres', name, 'pg_ctl', '-D', '/data/postgres', 'stop', '-m', 'fast', '-W'], stdout=subprocess.DEVNULL, check=False)
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        if docker('inspect', '--format', '{{.State.Running}}', name) == 'false':
            assert docker('inspect', '--format', '{{.State.ExitCode}}', name) != '0'
            break
        time.sleep(1)
    else:
        raise RuntimeError('数据库退出后应用没有停止')
    docker('rm', '-v', name)
    docker('network', 'create', network)
    password = uuid.uuid4().hex
    docker('volume', 'create', skill_volume)
    def launch_external():
        docker('run', '-d', '--name', name, '--network', network, '--stop-timeout', '90', '-p', '127.0.0.1::8787',
               '-v', skill_volume + ':/app/skills',
               '-e', f'FATE_PG_DSN=postgres://fate:{password}@{external_db}:5432/fate?sslmode=disable',
               '-e', 'FATE_DATA_DIR=/app/data', '-e', 'FATE_SKILL_DIR=/app/skills', image)
    launch_external()
    # The app must wait rather than crash when the external DB starts later.
    time.sleep(2)
    assert docker('inspect', '--format', '{{.State.Running}}', name) == 'true'
    docker('run', '-d', '--name', external_db, '--network', network,
           '-e', 'POSTGRES_USER=fate', '-e', 'POSTGRES_DB=fate', '-e', 'POSTGRES_PASSWORD='+password,
           'postgres:16-alpine3.22')
    wait_ready()
    docker('exec', name, 'sh', '-c', 'test ! -e /data/postgres/PG_VERSION && test -f /app/data/jwt.key')
    # Change persisted skills while running, then recreate with the same volume.
    docker('exec', name, 'rm', '-rf', '/app/skills/playwright-cli')
    docker('stop', name)
    assert docker('inspect', '--format', '{{.State.ExitCode}}', name) == '0'
    docker('rm', '-v', name)
    launch_external()
    wait_ready()
    docker('exec', name, 'sh', '-c', 'test ! -e /app/skills/playwright-cli && test -f /app/skills/.fate-default-skills-v1')
    docker('stop', name)
    print('通过：首次初始化、9 本字典导入与修改保留、离线 MCP 浏览器操作与 Skill 依赖、页面与健康检查、Bash PTY、仅回环数据库、重建持久化、平滑停止、数据库故障联动、外置数据库延迟就绪、重建不恢复已删除 Skill。')
finally:
    subprocess.run(['docker', 'rm', '-f', '-v', name, external_db], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    subprocess.run(['docker', 'network', 'rm', network], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    subprocess.run(['docker', 'volume', 'rm', volume, skill_volume], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
