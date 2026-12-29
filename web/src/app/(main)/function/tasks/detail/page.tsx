"use client";

import { PlannerTodos } from "./_tabs/planner-todos";
import type { PlannerTodo } from "@/lib/planner-todos";

import * as React from "react";
import { ExecutionModeControl, useExecutionMode } from "./execution-control";
import { TaskSettings } from "./task-settings";
import { TaskLogExportButton } from "./task-log-export";
import { TaskStatusControl } from "./task-status-control";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";

import {
  PanelLeftIcon,
  FolderIcon,
  ArchiveIcon,
  ArrowLeftIcon,
  CheckIcon,
  PauseIcon,
  PlayIcon,
  RadioIcon,
} from "lucide-react";
import { toast } from "sonner";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { Spinner } from "@/components/ui/spinner";
import { ModelPicker } from "@/components/model-picker";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { taskModelSelection } from "@/lib/task-model-settings";
import type { LLMProfile, Stats, Task } from "@/lib/types";

import { taskNavigation, taskViewURL } from "@/lib/task-navigation";
import { SessionsTab } from "./_tabs/sessions-tab";

// Secondary tabs (graphs and tables) are not on the session
// startup path. Load their code only when the corresponding tab mounts.
const BroadcastTab = dynamic(() => import("./_tabs/broadcast-tab").then((m) => m.BroadcastTab), {
  loading: TaskDetailLoading,
});
const AssetsTab = dynamic(() => import("./_tabs/assets-tab").then((m) => m.AssetsTab), { loading: TaskDetailLoading });
const CoverageGraphTab = dynamic(() => import("./_tabs/coverage-graph-tab").then((m) => m.CoverageGraphTab), {
  loading: TaskDetailLoading,
});
const FindingsTab = dynamic(() => import("./_tabs/findings-tab").then((m) => m.FindingsTab), {
  loading: TaskDetailLoading,
});
const GraphTab = dynamic(() => import("./_tabs/graph-tab").then((m) => m.GraphTab), { loading: TaskDetailLoading });
const OverviewTab = dynamic(() => import("./_tabs/overview-tab").then((m) => m.OverviewTab), {
  loading: TaskDetailLoading,
});

const ProfilesTab = dynamic(() => import("./_tabs/profiles-tab").then((m) => m.ProfilesTab), { loading: TaskDetailLoading });
const FilesTab = dynamic(() => import("./_tabs/files-tab").then((m) => m.FilesTab), { loading: TaskDetailLoading });
const TrafficTab = dynamic(() => import("./_tabs/traffic-tab").then((m) => m.TrafficTab), {
  loading: TaskDetailLoading,
});
const TABS = [
  { value: "profiles", label: "画像" },
  { value: "findings", label: "发现" },
  { value: "graph", label: "探索" },
  { value: "files", label: "文件" },
  { value: "traffic", label: "流量" },
];
const TASK_SECTIONS = [
  { value: "chat", label: "对话" },
  { value: "overview", label: "任务详情" },
  { value: "broadcast", label: "播报" },
];

function mergeTaskStats(task: Task, stats: Stats | null): Task {
  const active = stats?.active_task;
  if (!active || String(active.id) !== String(task.id)) return task;
  return {
    ...task,
    in_flight: active.in_flight ?? task.in_flight,
    goals_total: active.goals_total ?? task.goals_total,
    goals_met: active.goals_met ?? task.goals_met,
    engine_mode: stats?.engine_mode ?? active.engine_mode,
    // Lifecycle comes exclusively from the task DTO, never a late stats response.
  };
}

function TaskDetailLoading() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-10 text-center">
      <Spinner className="size-6 text-muted-foreground" aria-label="正在加载任务" />
      <p className="text-muted-foreground text-sm">正在加载任务…</p>
    </div>
  );
}

type TaskModelUpdate = Awaited<ReturnType<typeof api.updateTaskLLMProfiles>>;

function TaskHeaderModel({task,profiles,onUpdated}:{task:Task;profiles:LLMProfile[];onUpdated:(result:TaskModelUpdate)=>void}) {
  const [resolvedId,setResolvedId]=React.useState<number|undefined>();
  const [busy,setBusy]=React.useState(false);
  const [error,setError]=React.useState("");
  const selection=taskModelSelection(task);
  const bound=selection.ids.length>0;
  const exhausted=task.llm_failover_state==='chain_exhausted';
  React.useEffect(()=>{
    setResolvedId(undefined);
    setError("");
    if(bound)return;
    let active=true;
    const load=()=>{if(!document.hidden)void api.taskLLMResolution(task.id).then(result=>{
      if(active){setResolvedId(result.worker.profile_id);setError("");}
    }).catch(e=>{if(active)setError((e as Error).message);});};
    load();
    const timer=setInterval(load,30_000);
    return ()=>{active=false;clearInterval(timer);};
  },[bound,task.id]);
  const selected=exhausted?"":selection.active;
  const resolved=exhausted?undefined:profiles.find(profile=>String(profile.id)===String(bound?selected:resolvedId));
  async function change(value:string){
    if(busy)return;
    setBusy(true);
    try {
      const chosen=value==="default"?undefined:Number(value);
      const ids=chosen===undefined?[]:selection.ids.includes(value)?selection.ids.map(Number):[chosen,...selection.ids.map(Number)];
      const result=await api.updateTaskLLMProfiles(task.id,ids,chosen);
      onUpdated(result);
      toast.success(result.queued?"模型已切换，任务已进入恢复队列":result.resumed?"模型已切换，任务已恢复":"任务模型已切换，下一次模型请求生效");
    } catch(e) {toast.error(`切换模型失败：${(e as Error).message}`);}
    finally {setBusy(false);}
  }
  return <div className="task-header-model min-w-0" title={error||"本任务的模型配置；对 Planner、Worker 和 Main Agent 生效"}>
    <ModelPicker profiles={profiles} value={bound?selected:"default"} resolved={resolved} ariaLabel="任务模型"
      placeholder={exhausted?"候补模型已耗尽":error?"模型暂不可用":"选择模型"} showProfileName side="bottom"
      disabled={busy} onChange={value=>void change(value)} />
  </div>;
}

function TaskDetailInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const id = searchParams.get("id") ?? "";
  const [task, setTask] = React.useState<Task | null>(null);
  const [loaded, setLoaded] = React.useState(false);
  const { view: tab, explore, panel, section } = taskNavigation(searchParams);
  const tabNav = React.useRef<HTMLElement>(null);
  React.useEffect(() => {
    const nav = tabNav.current;
    if (nav && nav.scrollWidth > nav.clientWidth) {
      nav.querySelector('[aria-selected="true"], [data-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [id, loaded, tab, section]);
  const navigate = (patch: Record<string, string | null>) => {
    const next = taskViewURL(window.location.search, patch);
    // Radix can select on pointer down and focus before React commits the new URL.
    if (window.location.pathname + window.location.search !== next) window.history.pushState(null, "", next);
  };
  const setTab = (value: string) => navigate({ tab: value, panel: null, ...(value !== "findings" ? { finding: null } : {}) });
  const openTaskSection = (value: string) => navigate({
    tab: "sessions", section: value, panel: null, finding: null,
    session: null, activity: null, message_query: null, message_field: null, message_offset: null,
  });
  const [visited, setVisited] = React.useState<string[]>(["sessions", tab]);
  React.useEffect(() => setVisited((v) => (v.includes(tab) ? v : [...v, tab])), [tab]);
  const [visitedSections, setVisitedSections] = React.useState<string[]>([section]);
  React.useEffect(() => setVisitedSections((v) => v.includes(section) ? v : [...v, section]), [section]);
  const [processOpen, setProcessOpen] = React.useState(false);
  React.useEffect(() => {
    setProcessOpen(window.matchMedia("(min-width:1280px)").matches);
  }, [id]);
  const [findingCount, setFindingCount] = React.useState<number | null>(null);
  const [controlling, setControlling] = React.useState(false);
  React.useEffect(() => {
    let alive = true,busy=false;
    const load = () => {if(busy||document.hidden)return;busy=true;return api
        .taskFindingsPage(id, 1, 1, "desc")
        .then((r) => {
          if (alive) setFindingCount(r.total);
        })
        .catch(() => {
          if (alive) setFindingCount(null);
        }).finally(()=>{busy=false;});};
    void load();
    document.addEventListener("visibilitychange",load);
    const timer = setInterval(load, 5000);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange",load);
      clearInterval(timer);
    };
  }, [id]);
  const [profiles, setProfiles] = React.useState<LLMProfile[]>([]);
  const [plannerState,setPlannerState] = React.useState<{taskId:string;todos:PlannerTodo[]|null;connected:boolean}|null>(null);
  const [archiving, setArchiving] = React.useState(false);

  React.useEffect(() => {
    api
      .llmProfiles()
      .then(setProfiles)
      .catch(() => setProfiles([]));
  }, []);


  const taskLoadInFlight = React.useRef<symbol | null>(null);
  const statsLoadInFlight = React.useRef<symbol | null>(null);
  const latestStats = React.useRef<Stats | null>(null);
  const loadTask = React.useCallback(() => {
    if (taskLoadInFlight.current) return;
    const request = Symbol(id);
    taskLoadInFlight.current = request;
    api
      .task(id)
      .then((value) => {
        if (taskLoadInFlight.current !== request) return;
        const merged = mergeTaskStats(value, latestStats.current);
        setTask(merged);
        setLoaded(true);
      })
      .catch(() => {
        // Keep the last rendered task state during a transient poll failure.
      })
      .finally(() => {
        if (taskLoadInFlight.current === request) {
          taskLoadInFlight.current = null;
          setLoaded(true);
        }
      });
  }, [id]);
  const loadStats = React.useCallback(() => {
    if (statsLoadInFlight.current) return;
    const request = Symbol(id);
    statsLoadInFlight.current = request;
    api
      .stats(id)
      .then((value) => {
        if (statsLoadInFlight.current !== request) return;
        latestStats.current = value;
        setTask((current) => (current ? mergeTaskStats(current, value) : current));

      })
      .catch(() => {
        // Keep the last live state during a transient statistics failure.
      })
      .finally(() => {
        if (statsLoadInFlight.current === request) statsLoadInFlight.current = null;
      });
  }, [id]);
  const load = React.useCallback(() => {
    if(document.hidden)return;
    loadTask();
    loadStats();
  }, [loadStats, loadTask]);
  const refreshTaskModels=React.useCallback(()=>{
    taskLoadInFlight.current=null;
    loadTask();
  },[loadTask]);
  const applyTaskModels=React.useCallback((result:TaskModelUpdate)=>{
    setTask(current=>current?.id===result.id?{...current,llm_profile_ids:result.llm_profile_ids,
      active_llm_profile_id:result.active_llm_profile_id,llm_failover_state:result.llm_failover_state}:current);
    refreshTaskModels();
  },[refreshTaskModels]);
  React.useEffect(() => {
    setTask(null);
    setLoaded(false);
    latestStats.current = null;
    load();
    document.addEventListener("visibilitychange",load);
    const timer = setInterval(load, 5000);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange",load);
      taskLoadInFlight.current = null;
      statsLoadInFlight.current = null;
    };
  }, [load]);

  const executionMode = useExecutionMode(task, (mode) => {
    // Discard a poll started before the switch, then refresh from the saved mode.
    taskLoadInFlight.current = null;
    setTask((current) => current && { ...current, execution_mode: mode });
    load();
  });
  const modeControl = <ExecutionModeControl {...executionMode} />;

  async function togglePause() {
    if (task && ["done", "failed", "timeout"].includes(task.status)) return;
    if (controlling) return;
    setControlling(true);
    const next = task?.status !== 'paused' && task?.status !== 'needs_attention';
    try {
      const result = await api.controlTask(id, next ? "pause" : "resume");
      taskLoadInFlight.current = null;
      load();
      if (next) toast.info("暂停请求已提交，等待执行器确认");
      else if (result.queued) toast.info("恢复请求已进入队列");
      else if (result.execution_mode === "manual") toast.success("任务已恢复（手工模式）");
      else toast.success("任务已恢复");
    } catch (e) {
      toast.error(`操作失败：${(e as Error).message}`);
    } finally {
      setControlling(false);
    }
  }

  async function archiveTask() {
    if (!task || archiving) return;
    setArchiving(true);
    try {
      await api.archiveTask(task.id);
      toast.success("任务已归档");
      router.push("/function/tasks?tab=archived");
    } catch (error) {
      toast.error(`归档失败：${(error as Error).message}`);
      setArchiving(false);
    }
  }

  if (!task) {
    if (!loaded) return <TaskDetailLoading />;

    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-10 text-center">
        <p className="text-muted-foreground">任务 {id} 已被删除、归档或不存在</p>
        <Button asChild variant="outline">
          <Link href="/function/tasks">
            <ArrowLeftIcon /> 返回任务列表
          </Link>
        </Button>
      </div>
    );
  }

  const completed = task.status === "done";
  const terminal = ["done", "failed", "timeout"].includes(task.status);
  const archiveLifecycleEligible = terminal || task.status === "paused";
  const canArchive = archiveLifecycleEligible && !task.archive_blocked_by_task_id;
  let archiveDisabledReason = task.queued ? "排队中的任务必须先暂停" : "运行中的任务必须先暂停";
  if (archiveLifecycleEligible && task.archive_blocked_by_task_id) {
    archiveDisabledReason = `任务被未归档任务 #${task.archive_blocked_by_task_id} 直接继承，请先归档依赖任务`;
  }
  let controlVariant: "default" | "secondary" | "outline" = "outline";
  let controlIcon = <PauseIcon data-icon="inline-start" />;
  let controlLabel = "暂停";
  if (terminal) {
    controlVariant = "secondary";
    controlIcon = <CheckIcon data-icon="inline-start" />;
    controlLabel = completed ? "已完成" : "已结束";
  } else if (task.status==='paused'||task.status==='needs_attention') {
    controlVariant = "default";
    controlIcon = <PlayIcon data-icon="inline-start" />;
    controlLabel = "恢复";
  }
  if (task.pause_pending) {
    controlLabel = task.pause_overdue ? "停止未确认" : "等待停止确认";
    controlIcon = task.pause_overdue ? <PauseIcon /> : <Spinner />;
  }
  const archiveTrigger = (
    <Button
      size="icon-sm"
      variant="ghost"
      disabled={!canArchive || archiving}
      aria-label={canArchive ? "归档任务" : archiveDisabledReason}
    >
      {archiving ? <Spinner /> : <ArchiveIcon />}
    </Button>
  );

  return (
    <div className="task-workspace flex min-w-0 flex-1 flex-col">
      <header className="task-header shrink-0 border-b bg-card">
        <div className="task-header-title">
          <div className="task-header-breadcrumb">
            <SidebarTrigger />
            <Button asChild size="icon-sm" variant="ghost">
              <Link href="/function/tasks" aria-label="返回任务列表" title="返回任务列表">
                <FolderIcon />
              </Link>
            </Button>
          </div>
          <h1 className="min-w-0 truncate" title={task.name || task.description}>
            {task.name || task.description || `任务 #${id}`}
          </h1>
        </div>
        <div className="task-header-controls" role="group" aria-label="任务工具栏">
          <div className="task-header-lifecycle">
            <TaskStatusControl key={`task-status:${id}`} task={task} disabled={controlling} onUpdated={load} />
            {!terminal && <Button
              data-task-pause-control
              size="sm"
              variant={controlVariant}
              title={controlling ? "等待确认" : controlLabel}
              aria-label={controlling ? "等待确认" : controlLabel}
              onClick={togglePause}
              disabled={terminal || controlling || task.pause_pending}
            >
              {controlling ? <Spinner /> : controlIcon}
              <span>{controlling ? "等待确认" : controlLabel}</span>
            </Button>}
          </div>
          <div className="task-header-mode">{modeControl}</div>
          <div className="task-header-settings">
            <PlannerTodos key={`planner-todos:${id}`} todos={plannerState?.taskId===id?plannerState.todos:null} connected={plannerState?.taskId===id&&plannerState.connected} />
            <TaskHeaderModel task={task} profiles={profiles} onUpdated={applyTaskModels} />
          </div>
          <div className="task-header-tools">
            <Button asChild variant="ghost" size="icon-sm">
              <Link href={`/function/llm-records?task=${encodeURIComponent(id)}`} aria-label="任务 LLM 录制" title="任务 LLM 录制">
                <RadioIcon />
              </Link>
            </Button>
            <TaskLogExportButton key={id} task={task} iconOnly />
            <Button
              variant={processOpen && tab === "sessions" && section === "chat" ? "secondary" : "ghost"}
              size="icon-sm"
              aria-label="执行过程"
              title="执行过程"
              aria-expanded={processOpen && tab === "sessions" && section === "chat" && panel !== "settings"}
              onClick={() => {
                navigate({ tab: "sessions", section: "chat", panel: null });
                setProcessOpen(!(processOpen && tab === "sessions" && section === "chat" && panel !== "settings"));
              }}
            >
              <PanelLeftIcon />
            </Button>
          </div>
        </div>
        <nav ref={tabNav} aria-label="任务导航" className="task-header-tabs">
          <div className="task-header-tab-row">
            <div className="task-header-task-menu" data-selected={tab === "sessions"}>
              {tab !== "sessions" && (
                <Button size="sm" variant="ghost" onClick={() => openTaskSection("chat")}>
                  任务
                </Button>
              )}
              <Select value={tab === "sessions" ? section : ""} onValueChange={openTaskSection}>
                <SelectTrigger size="sm" aria-label="选择任务视图">
                  {tab === "sessions" && <SelectValue />}
                </SelectTrigger>
                <SelectContent position="popper" align="end">
                  <SelectGroup>
                    {TASK_SECTIONS.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
            <Tabs value={tab} onValueChange={setTab}>
              <TabsList variant="line" aria-label="其他任务视图">
                {TABS.map(({ value, label }) => (
                  <TabsTrigger value={value} key={value}>
                    {label}
                    {value === "findings" && findingCount != null && findingCount > 0 && (
                      <span className="task-header-tab-count">{findingCount}</span>
                    )}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>
        </nav>
      </header>
      {task.pause_overdue && (
        <div role="status" className="border-b bg-amber-500/10 px-4 py-2 text-xs text-amber-800 dark:text-amber-300">
          停止确认超时，已停止派发，后台仍在检查执行器退出状态。
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-hidden">
        <section hidden={tab !== "sessions"} className="flex h-full min-h-0 flex-col">
          <div hidden={section !== "chat"} className="min-h-0 flex-1">
          <SessionsTab
            key={id}
            taskId={id}
            visible={tab === "sessions" && section === "chat"}
            processOpen={processOpen && tab === "sessions" && section === "chat" && panel !== "settings"}
            onProcessOpenChange={setProcessOpen}
            onPlannerStateChange={setPlannerState}
            onModelTransition={refreshTaskModels}
            pausePending={task.pause_pending}
            workerExecutionAllowed={!task.paused && !task.queued && !task.pause_pending && task.status === "running"}
          />
          </div>
          {visitedSections.includes("overview") && <div hidden={section !== "overview"} className="task-scroll-panel min-h-0 flex-1"><OverviewTab taskId={id} visible={tab === "sessions" && section === "overview"} /></div>}
          {visitedSections.includes("broadcast") && <div hidden={section !== "broadcast"} className="task-scroll-panel min-h-0 flex-1"><BroadcastTab taskId={id} visible={tab === "sessions" && section === "broadcast"} /></div>}
        </section>
        {tab === "profiles" && (
          <section aria-label="资产画像" className="task-scroll-panel">
            <ProfilesTab key={id} taskId={id} />
          </section>
        )}
        {visited.includes("findings") && (
          <section hidden={tab !== "findings"} className="task-scroll-panel task-findings-panel">
            <FindingsTab taskId={id} active={tab === "findings"} findingRef={searchParams.get("finding")} search={searchParams.toString()} />
          </section>
        )}
        {visited.includes("graph") && (
          <section hidden={tab !== "graph"} className="task-scroll-panel">
            <Tabs value={explore} onValueChange={(value) => navigate({ tab: "graph", explore: value })}>
              <TabsList variant="line">
                <TabsTrigger value="graph">探索图</TabsTrigger>
                <TabsTrigger value="coverage">资产覆盖图</TabsTrigger>
                <TabsTrigger value="assets">测试资产</TabsTrigger>
              </TabsList>
              <TabsContent value="graph" forceMount hidden={explore !== "graph"}>
                <GraphTab taskId={id} active={tab === 'graph' && explore === 'graph'} />
              </TabsContent>
              <TabsContent value="coverage" forceMount hidden={explore !== "coverage"}>
                <CoverageGraphTab taskId={id} coverageEnabled={task.coverage_enabled !== false} />
              </TabsContent>
              <TabsContent value="assets" forceMount hidden={explore !== "assets"}>
                <AssetsTab taskId={id} />
              </TabsContent>
            </Tabs>
          </section>
        )}
        {visited.includes("files") && (
          <section hidden={tab !== "files"} className="task-scroll-panel">
            <FilesTab taskId={id} />
          </section>
        )}
        {visited.includes("traffic") && (
          <section hidden={tab !== "traffic"} className="task-network-panel h-full min-h-0">
            <TrafficTab taskId={id} />
          </section>
        )}
      </div>
      {panel === "settings" && <TaskSettings task={task} modeControl={modeControl} profiles={profiles} onClose={()=>navigate({tab,panel:null})} onUpdated={refreshTaskModels} archive={<>
{canArchive ? (
                    <AlertDialog>
                      <AlertDialogTrigger asChild>{archiveTrigger}</AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>归档任务 #{task.id}？</AlertDialogTitle>
                          <AlertDialogDescription>
                            任务图谱、关联记录、独占资产与流量、工作文件和 LLM
                            任务将移到“已归档”。工作文件压缩后可还原到原目录，数据库记录继续保留。
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>取消</AlertDialogCancel>
                          <AlertDialogAction onClick={() => void archiveTask()}>确认归档</AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  ) : (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="inline-flex">{archiveTrigger}</span>
                      </TooltipTrigger>
                      <TooltipContent>{archiveDisabledReason}</TooltipContent>
                    </Tooltip>
                  )}
</>}/>}
    </div>
  );
}

// useSearchParams must sit under a Suspense boundary for static export.
export default function TaskDetailPage() {
  return (
    <React.Suspense fallback={<TaskDetailLoading />}>
      <TaskDetailRoute />
    </React.Suspense>
  );
}

function TaskDetailRoute() {
  const params = useSearchParams();
  return <TaskDetailInner key={params.get("id") ?? ""} />;
}
