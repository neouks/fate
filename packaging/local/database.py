"""PostgreSQL configuration for the local launcher."""

from getpass import getpass
import json
import os
from pathlib import Path
import tempfile


def save_config(config_path, config):
    config_path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=config_path.parent,
                                         prefix=".fate-config-", delete=False) as output:
            temporary = Path(output.name)
            os.chmod(temporary, 0o600)
            json.dump(config, output, ensure_ascii=False, indent=2)
            output.write("\n")
        os.replace(temporary, config_path)
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


def configure_database(root, env):
    env = env.copy()
    requested_path = env.get("FATE_CONFIG", env.get("SERIES_CONFIG"))
    config_path = Path(root) / ((requested_path or "").strip() or "config.json")
    config = json.loads(config_path.read_text(encoding="utf-8-sig")) if config_path.exists() else {}
    if not isinstance(config, dict):
        raise ValueError("config.json 必须为 JSON 对象。")
    server = config.get("server") or {}
    if not isinstance(server, dict):
        raise ValueError("server 必须为 JSON 对象。")
    default_port = env.get("FATE_PORT") or server.get("port") or 8787
    while True:
        value = input(f"服务端口 [{default_port}]：").strip() or str(default_port)
        if value.isascii() and value.isdigit() and 1 <= int(value) <= 65535:
            break
        print("端口须为 1～65535 的整数。")
    config["server"] = {**server, "port": int(value)}
    save_config(config_path, config)
    env["FATE_PORT"] = value
    env["FATE_CONFIG"] = str(config_path.resolve())

    if env.get("FATE_PG_DSN", env.get("SERIES_PG_DSN")):
        if input("已设置数据库环境变量，直接使用？[Y/n]：").strip().lower() != "n":
            return env
    saved = config.get("database") or {}
    if not isinstance(saved, dict):
        raise ValueError("database 必须为 JSON 对象。")
    if (saved.get("dsn") or all(saved.get(key) for key in ("host", "user", "dbname"))) and saved.get("password") != "replace-with-your-password":
        if input("已保存数据库配置，直接使用？[Y/n]：").strip().lower() != "n":
            env.pop("FATE_PG_DSN", None)
            env.pop("SERIES_PG_DSN", None)
            return env
    print("请先在本机或远端准备 PostgreSQL 16+ 数据库及账户。")

    def field(label, key, default):
        previous = saved.get(key) or default
        return input(f"{label} [{previous}]：").strip() or previous

    host = field("数据库地址", "host", "127.0.0.1")
    while True:
        value = field("数据库端口", "port", 5432)
        if str(value).isascii() and str(value).isdigit() and 1 <= int(value) <= 65535:
            break
        print("端口须为 1～65535 的整数。")
    name = field("数据库名称", "dbname", "fate")
    user = field("数据库账号", "user", "fate")
    old_password = saved.get("password", "")
    if old_password == "replace-with-your-password":
        old_password = ""
    password = getpass("数据库密码" + (" [回车保留原密码]" if old_password else "") + "：")
    config["database"] = {**saved, "host": host, "port": int(value), "dbname": name,
                          "user": user, "password": password or old_password,
                          "sslmode": saved.get("sslmode", "disable")}
    config["database"].pop("dsn", None)
    save_config(config_path, config)
    env.pop("FATE_PG_DSN", None)
    env.pop("SERIES_PG_DSN", None)
    print("数据库配置已保存。")
    return env
