"""Exercise the actual offline-image Compose deployment in a disposable project."""
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import uuid
from deploy import deploy

image=sys.argv[1] if len(sys.argv)>1 else 'fate:smoke'
project='fate-deploy-check-'+uuid.uuid4().hex[:10]
with socket.socket() as probe:
    probe.bind(('127.0.0.1',0))
    port=probe.getsockname()[1]
with tempfile.TemporaryDirectory(prefix='fate-deploy-check-') as folder:
    root=Path(folder)
    shutil.copy2(Path(__file__).resolve().parents[2]/'docker-compose.all-in-one.yml',root)
    env={**os.environ,'FATE_IMAGE':image,'FATE_PORT':str(port),'FATE_BIND':'127.0.0.1','COMPOSE_PROJECT_NAME':project,'FATE_DOCKER_OFFLINE':'1'}
    env.pop('POSTGRES_PASSWORD',None)
    try:
        deploy(root,env=env)
        # A second deployment exercises reuse of the existing container and data volume.
        deploy(root,env=env)
        print('通过：真实 Compose 部署、离线镜像复用、健康检查、重复部署。')
    finally:
        subprocess.run(['docker','compose','--project-directory',str(root),'-f',str(root/'docker-compose.all-in-one.yml'),
                        'down','--volumes','--remove-orphans'],env=env,check=False,timeout=120)
