import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('fate_docker_deploy', Path(__file__).resolve().parents[1] / 'packaging/docker/deploy.py')
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


class DockerDeployTests(unittest.TestCase):
    def scenario(self, root, *, pulls=True, local=True, source=False, architecture='amd64', postgres=False, up=True):
        (root / 'docker-compose.all-in-one.yml').touch()
        if source:
            file=root / 'apps/server/src/index.ts'
            file.parent.mkdir(parents=True)
            file.touch()
        services={'fate': {'image':'fate:test','platform':'linux/amd64'}}
        if postgres:
            services['postgres']={'image':'postgres:test','platform':'linux/amd64'}
        calls=[]
        built=False
        def run(command, **kwargs):
            nonlocal built
            calls.append(command)
            self.assertIn('timeout', kwargs)
            if command[1]=='info':
                return SimpleNamespace(stdout=json.dumps({'OSType':'linux','Architecture':'aarch64'}),returncode=0)
            if command[-3:]==['config','--format','json']:
                return SimpleNamespace(stdout=json.dumps({'services':services,'volumes':{'pgdata':{'name':'existing_pgdata'}}}),returncode=0)
            if command[1:4]==['volume','ls','-q']:
                return SimpleNamespace(stdout='existing_pgdata\n',returncode=0)
            if 'pull' in command and not pulls:
                raise subprocess.CalledProcessError(1,command)
            if command[1:3]==['image','inspect']:
                exists=(local or built) and not (postgres and command[-1]=='postgres:test')
                return SimpleNamespace(returncode=0 if exists else 1,stdout=json.dumps([{'Os':'linux','Architecture':'amd64' if built else architecture}]))
            if command[1]=='build':built=True
            if 'up' in command and not up:raise subprocess.CalledProcessError(1,command)
            return SimpleNamespace(stdout='127.0.0.1:8787\n',returncode=0)
        return calls,run

    def test_offline_matching_image_is_preferred_even_when_source_exists(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);calls,run=self.scenario(root,pulls=False,source=True)
            with patch.object(deploy.subprocess,'run',side_effect=run),patch.object(deploy.time,'sleep'):
                deploy.deploy(root,env={})
            self.assertFalse(any(call[1]=='build' for call in calls))
            self.assertEqual(sum('pull' in call for call in calls),2)
            self.assertTrue(any('up' in call and '--wait' in call for call in calls))

    def test_wrong_architecture_builds_selected_platform_or_fails_without_source(self):
        for source in (True,False):
            with self.subTest(source=source),tempfile.TemporaryDirectory() as d:
                root=Path(d);calls,run=self.scenario(root,pulls=False,architecture='arm64',source=source)
                with patch.object(deploy.subprocess,'run',side_effect=run),patch.object(deploy.time,'sleep'):
                    if source:deploy.deploy(root,env={})
                    else:
                        with self.assertRaisesRegex(RuntimeError,'docker load'):deploy.deploy(root,env={})
                if source:
                    build=next(call for call in calls if call[1]=='build')
                    self.assertEqual(build[build.index('--platform')+1],'linux/amd64')
                else:self.assertFalse(any('up' in call for call in calls))

    def test_missing_postgres_image_never_replaces_running_services(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);calls,run=self.scenario(root,pulls=False,postgres=True)
            with patch.object(deploy.subprocess,'run',side_effect=run),patch.object(deploy.time,'sleep'):
                with self.assertRaisesRegex(RuntimeError,'服务 postgres'):deploy.deploy(root,env={})
            self.assertFalse(any('up' in call for call in calls))

    def test_health_failure_reports_status_without_deleting_data(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);calls,run=self.scenario(root,up=False)
            with patch.object(deploy.subprocess,'run',side_effect=run):
                with self.assertRaisesRegex(RuntimeError,'未就绪'):deploy.deploy(root,env={})
            self.assertTrue(any(call[-2:]==['ps','--all'] for call in calls))
            self.assertFalse(any('down' in call or 'rm' in call for call in calls))

    def test_existing_database_configuration_retains_old_compose(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);calls,run=self.scenario(root)
            (root / '.env').write_text('POSTGRES_PASSWORD=existing-password\n')
            with patch.object(deploy.subprocess,'run',side_effect=run):deploy.deploy(root,env={})
            self.assertTrue(all(str(root.resolve() / 'docker-compose.yml') in call for call in calls if call[1]=='compose'))
            self.assertEqual((root / '.env').read_text(),'POSTGRES_PASSWORD=existing-password\n')

    def test_explicit_offline_mode_never_pulls_or_builds(self):
        for local in (True,False):
            with self.subTest(local=local),tempfile.TemporaryDirectory() as d:
                root=Path(d);calls,run=self.scenario(root,local=local,source=True)
                with patch.object(deploy.subprocess,'run',side_effect=run):
                    if local:deploy.deploy(root,env={'FATE_DOCKER_OFFLINE':'1'})
                    else:
                        with self.assertRaisesRegex(RuntimeError,'docker load'):deploy.deploy(root,env={'FATE_DOCKER_OFFLINE':'1'})
                self.assertFalse(any('pull' in call or call[1]=='build' for call in calls))

    def test_daemon_failure_exits_before_changing_containers(self):
        with tempfile.TemporaryDirectory() as d:
            with patch.object(deploy.subprocess,'run',side_effect=subprocess.TimeoutExpired('docker info',30)) as run:
                with self.assertRaisesRegex(RuntimeError,'引擎未就绪'):deploy.deploy(Path(d),env={})
            self.assertEqual(run.call_count,1)

    def test_deployment_lock_is_released_and_rejects_concurrent_deploy(self):
        with tempfile.TemporaryDirectory() as d:
            lock=Path(d)/'lock'
            with deploy.deployment_lock(lock):
                with self.assertRaisesRegex(RuntimeError,'已有 Docker'):
                    with deploy.deployment_lock(lock):pass
            with deploy.deployment_lock(lock):pass

    def test_failed_first_install_password_does_not_force_empty_legacy_layout(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);(root/'docker-compose.all-in-one.yml').touch();(root/'.env').write_text('POSTGRES_PASSWORD=unused\n')
            with patch.object(deploy.subprocess,'run',side_effect=[
                SimpleNamespace(stdout=json.dumps({'volumes':{'pgdata':{'name':'new_pgdata'}}})),
                SimpleNamespace(stdout='other_pgdata\n')]):
                self.assertFalse(deploy.legacy_install(root,root/'.env',{}))

if __name__=='__main__':unittest.main()
