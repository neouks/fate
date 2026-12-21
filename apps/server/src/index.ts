import {captureConsole} from './http/routes/logs.js';
import {normalizeVersion} from './release-info.js';
import {configureUsageOutbox,replayUsageOutbox,closeUsageOutbox} from './pi/usage-meter.js';
import { makeModelResolver } from "./pi/modelResolver.js";
// FATE TS 后端入口：解析启动参数，打开数据库（含幂等迁移），构造引擎（模型源 =
// 激活 llm_profile → pi-ai 自定义 provider），监听 HTTP。
// 出口网关（:8788）随 -proxy 启动；本入口的职责与 Go 版 cmd/series/main.go 对齐（去除 selfupdate）。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildModelSource } from "./pi/providerFromProfile.js";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { buildApp } from "./http/app.js";
import { loadOrCreateJWTKey } from "./http/auth.js";
import { openDatabase, type Database } from "./db/index.js";
import { startEgressGateway, type EgressGateway } from "./egress/index.js";
import { configureAgentEnv } from "./agent/roles.js";
import { postgresDSN, skillDir, redactDSN } from "./config/index.js";
import { Engine, defaultEngineConfig, type ModelResolver } from "./engine/engine.js";
import type { ModelSource } from "./agent/roles.js";

// Source and compiled entry points both sit one level below the package manifest.
// Keep the product version separate from deployment dates and Git commit IDs.
const VERSION = normalizeVersion((process.env.FATE_VERSION ?? process.env.SERIES_VERSION) ?? JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);

interface Flags {
  addr: string;
  dataDir: string;
  proxy: string;
}

function parseFlags(argv: string[]): Flags {
  const flags: Flags = { addr: ":8787", dataDir: "./data", proxy: "127.0.0.1:8788" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = argv[i + 1];
    if (a === "-addr" && next) {
      flags.addr = next;
      i++;
    } else if (a === "-data" && next) {
      flags.dataDir = next;
      i++;
    } else if (a === "-proxy" && next !== undefined) {
      flags.proxy = next;
      i++;
    }
  }
  return flags;
}

function normalizeAddr(addr: string): string {
  return addr.startsWith(":") ? `0.0.0.0${addr}` : addr;
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  const { dsn, source } = postgresDSN();
  console.log(`[config] 数据库来源: ${source} (${redactDSN(dsn)})`);
  const skillsRoot = skillDir();
  console.log(`[config] skill 目录: ${skillsRoot}`);

  mkdirSync(flags.dataDir, { recursive: true });

  // An updater may restore the old executable after a failed start. Track
  // whether the candidate could have applied migrations before doing so.
  const updateDBMarker = process.env.FATE_UPDATE_DB_MARKER;
  const updateStop = process.env.FATE_UPDATE_STOP_FILE;
  if (updateStop && existsSync(updateStop)) return;
  if (updateDBMarker) writeFileSync(updateDBMarker, 'database-starting\n', { mode: 0o600 });
  const db = await openDatabase();
  const closeLogs=captureConsole(db);
  configureUsageOutbox(db,flags.dataDir);
  await replayUsageOutbox(db);
  let replaying=false;
  const usageTimer=setInterval(()=>{if(replaying)return;replaying=true;void replayUsageOutbox(db).catch(()=>undefined).finally(()=>{replaying=false;});},5000);usageTimer.unref();
  console.log("[db] schema 迁移完成（幂等）");

  // 出口代理：-proxy 非空时启动，验证执行身份和暂停状态并记录流量。
  let gateway: EgressGateway | null = null;
  if (flags.proxy !== "") {
    gateway = await startEgressGateway(db, flags.proxy, flags.dataDir);
    console.log(`[egress] 出口网关 listening on ${gateway.addr}（worker 代理 ${gateway.proxyURL()}）`);
  }

  configureAgentEnv({ skillsDir: skillsRoot, caFile: gateway?.caFile });

  const workers = await db.platform().workers().catch(() => 3);
  const engine = new Engine(
    db,
    { ...defaultEngineConfig(), workers },
    makeModelResolver(db),
    flags.dataDir,
    gateway?.addr,
  );

  const jwtKey = loadOrCreateJWTKey(process.cwd());
  const app = buildApp({
    version: VERSION,
    startedAt: Date.now(),
    db,
    engine,
    jwtKey,
    skillsRoot,
    dataDir: flags.dataDir,
  });

  const host = normalizeAddr(flags.addr);
  const idx = host.lastIndexOf(":");
  const listenHost = host.slice(0, idx) || "0.0.0.0";
  const listenPort = Number(host.slice(idx + 1)) || 8787;

  await app.listen({ host: listenHost, port: listenPort });
  console.log(
    `FATE ${VERSION} (pi refactor) listening on ${listenHost}:${listenPort} (data=${flags.dataDir}, workers=${workers}, egress=${flags.proxy || "disabled"})`,
  );

  if ((process.env.FATE_DISABLE_SCHEDULER ?? process.env.SERIES_DISABLE_SCHEDULER) === "1") {
    console.log("[engine] 自动调度已关闭，仅提供页面和 API 调试服务");
  } else {
    engine.startScheduler();
  }

  let shuttingDown=false;
  const shutdown = async (signal: string) => {
    if(shuttingDown)return;shuttingDown=true;
    console.log(`[shutdown] 收到 ${signal}，正在停止…`);
    await engine.shutdown();
    await gateway?.close().catch(() => undefined);
    await app.close().catch(() => undefined);
    clearInterval(usageTimer);
    await replayUsageOutbox(db).catch(()=>undefined);
    // Preserve the only surviving receipts if disk and DB are both unavailable.
    // A forced process kill remains a data-loss boundary; graceful exit waits.
    for(;;){
      try{await closeUsageOutbox(db);break;}
      catch{console.error('[shutdown] 用量尚未持久保存，等待存储恢复');await new Promise(resolve=>setTimeout(resolve,5000));await replayUsageOutbox(db).catch(()=>undefined);}
    }
    await closeLogs();
    await db.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  if (updateStop) {
    const timer = setInterval(() => {
      if (existsSync(updateStop)) { clearInterval(timer); void shutdown('update rollback'); }
      else if (!existsSync(path.dirname(updateStop))) clearInterval(timer);
    }, 250);
    timer.unref();
  }
  const updateReady = process.env.FATE_UPDATE_READY_FILE;
  if (updateReady) writeFileSync(updateReady, String(process.pid), { mode: 0o600 });
}

main().catch((err) => {
  console.error("启动失败:", err);
  process.exit(1);
});
