"use client";

import { taskGateLabels, type TaskGateMode } from "@/lib/task-gate-policy";
import { GoalCompletionControl } from "@/components/goal-completion-control";
import { InputGroup, InputGroupAddon, InputGroupTextarea } from "@/components/ui/input-group";
import type { GoalOperator } from "@/lib/types";
import * as React from "react";
import {
  ArrowLeftIcon, ArrowRightIcon, CheckIcon, ChevronRightIcon, CompassIcon, LayersIcon, TargetIcon,
  PaperclipIcon, PencilLineIcon, PlusIcon, SlidersHorizontalIcon, WandSparklesIcon, type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { Task, TaskCategory, Company, LLMProfile, ChatAttachment } from "@/lib/types";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@/components/ui/collapsible";
import { Checkbox } from "@/components/ui/checkbox";
import { Spinner } from "@/components/ui/spinner";
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxValue,
  useComboboxAnchor,
} from "@/components/ui/combobox";
import { TablePagination } from "@/components/table-pagination";
import { StatusBadge } from "@/components/status-badge";
import { TaskLLMProfileChain } from "@/components/task-llm-profile-chain";
import { TaskTemplateLibrary } from "@/components/task-template-library";
const MAX_SOURCE_TASKS = 8;

const CREATION_MODES = [
  { value: "manual", label: "手动填写", icon: PencilLineIcon },
  { value: "auto", label: "自动场景", icon: WandSparklesIcon },
] as const;

const AUTO_SCENARIOS = [
  { value: "default", label: "默认场景", icon: CompassIcon, hint: "模型判断何时结束" },
  { value: "breadth", label: "广度优先", icon: LayersIcon, hint: "侧重发现数量" },
  { value: "depth", label: "深度优先", icon: TargetIcon, hint: "侧重问题严重性" },
] as const;

const REPORT_SEVERITIES = [
  { value: "critical", label: "严重" },
  { value: "high", label: "高危" },
  { value: "medium", label: "中危" },
  { value: "low", label: "低危" },
] as const;

const TASK_GATE_OPTIONS = (Object.keys(taskGateLabels) as TaskGateMode[]).map((value) => ({
  value,
  label: taskGateLabels[value],
}));

const AUDIT_DESCRIPTIONS: Record<TaskGateMode, string> = {
  block: "命中规则时拦截，未命中时按全局设置决定是否调用审查模型。",
  off: "关闭审计后，工具授权仍然有效。",
  ask: "命中规则或审查提示风险时，等待人工确认。",
};

type CreationMode = (typeof CREATION_MODES)[number]["value"];
type AutoScenario = (typeof AUTO_SCENARIOS)[number]["value"];
type ReportSeverity = (typeof REPORT_SEVERITIES)[number]["value"];

function addressLines(text: string): string[] {
  return [...new Set(text.split(/\r\n?|\n/).map((line) => line.trim()).filter(Boolean))];
}

function TaskOptionGroup<Value extends string>({
  legend,
  value,
  options,
  onChange,
  disabled,
  variant = "segments",
  description,
  className,
}: {
  legend: string;
  value: Value;
  options: readonly { value: Value; label: string; icon?: LucideIcon; hint?: string }[];
  onChange: (value: Value) => void;
  disabled?: boolean;
  variant?: "mode" | "scenario" | "segments" | "list";
  description?: string;
  className: string;
}) {
  const id = React.useId();

  return (
    <FieldSet className="min-w-0 gap-2" disabled={disabled} aria-describedby={description ? `${id}-hint` : undefined}>
      <FieldLegend variant="label" className={variant === "mode" ? "sr-only" : undefined}>{legend}</FieldLegend>
      <div className={`task-options task-options--${variant} grid ${className}`}>
        {options.map(({ value: option, label, icon: Icon, hint }, index) => {
          const optionId = `${id}-${index}`;
          return (
            <div key={option} className="relative flex min-w-0">
              <input
                id={optionId}
                type="radio"
                name={id}
                value={option}
                checked={option === value}
                aria-describedby={hint ? `${optionId}-hint` : undefined}
                onChange={() => onChange(option)}
                className="task-option-radio"
              />
              <FieldLabel htmlFor={optionId} className="task-option">
                <span className="flex min-w-0 items-center gap-2">
                  {Icon && <Icon aria-hidden="true" className="size-4 shrink-0" />}
                  {label}
                </span>
                {hint && <span id={`${optionId}-hint`} aria-hidden="true" className="task-option-hint">{hint}</span>}
                {variant === "scenario" && option === value && <CheckIcon aria-hidden="true" className="task-option-check pointer-events-none" />}
              </FieldLabel>
            </div>
          );
        })}
      </div>
      {description && <FieldDescription id={`${id}-hint`}>{description}</FieldDescription>}
    </FieldSet>
  );
}
// fmtBytes renders a human file size for the upload manifest.
function fmtBytes(n: number): string {
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MB`;
  if (n >= 1 << 10) return `${(n / (1 << 10)).toFixed(1)} KB`;
  return `${n} B`;
}

// UPLOAD_MARKER labels the auto-appended block of uploaded-file paths inside the task
// description, so re-uploads append under the same block instead of adding a new header.
const UPLOAD_MARKER = "【上传文件（绝对路径）】";

// appendUploads folds newly-uploaded files' ABSOLUTE paths into the description as a
// Read/Bash-friendly manifest — the worker opens them by path. Keeps one marked block:
// first upload adds the header, later uploads append bullets under it.
function appendUploads(desc: string, atts: ChatAttachment[]): string {
  const bullets = atts.map((a) => `- ${a.abs ?? a.path}（${fmtBytes(a.size)}）`).join("\n");
  if (desc.includes(UPLOAD_MARKER)) {
    return `${desc.replace(/\s*$/, "")}\n${bullets}\n`;
  }
  const head = desc.trim() ? `${desc.replace(/\s*$/, "")}\n\n` : "";
  return `${head}${UPLOAD_MARKER} worker 可用 Read/Bash 按路径打开：\n${bullets}\n`;
}

function SourceTaskPicker({
  tasks: initialTasks,
  value,
  onValueChange,
  portalContainer,
}: {
  tasks: Task[];
  value: string[];
  onValueChange: (value: string[]) => void;
  portalContainer?: React.RefObject<HTMLElement | null>;
}) {
  const anchor = useComboboxAnchor();
  const [query, setQuery] = React.useState(""),
    [sourcePage, setSourcePage] = React.useState(1);
  const [tasks, setTasks] = React.useState<Task[]>(initialTasks),
    [sourceTotal, setSourceTotal] = React.useState(0);
  const [error, setError] = React.useState(""),
    [retry, setRetry] = React.useState(0);
  React.useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      void api
        .tasks({ page: sourcePage, page_size: 20, q: query })
        .then((r) => {
          if (active) {
            setTasks(r.tasks);
            setSourceTotal(r.total ?? 0);
            setError("");
          }
        })
        .catch(() => {
          if (active) setError("来源任务读取失败");
        });
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, sourcePage, retry]);
  const tasksByID = React.useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const taskIDs = React.useMemo(() => tasks.map((task) => task.id), [tasks]);
  const atLimit = value.length >= MAX_SOURCE_TASKS;

  const handleValueChange = (next: string[]) => {
    onValueChange(next.slice(0, MAX_SOURCE_TASKS));
  };

  return (
    <>
      {error && (
        <p role="alert">
          {error}
          <Button type="button" variant="ghost" size="sm" onClick={() => setRetry((v) => v + 1)}>
            重试
          </Button>
        </p>
      )}
      <Combobox
        items={taskIDs}
        filter={null}
        inputValue={query}
        onInputValueChange={(text) => {
          setQuery(text);
          setSourcePage(1);
        }}
        itemToStringLabel={(taskID) => {
          const task = tasksByID.get(taskID);
          return task ? `${task.id} ${task.description} ${task.goal}` : taskID;
        }}
        multiple
        value={value}
        onValueChange={handleValueChange}
      >
        <ComboboxChips ref={anchor}>
          <ComboboxValue>
            {value.map((taskID) => (
              <ComboboxChip key={taskID}>#{taskID}</ComboboxChip>
            ))}
          </ComboboxValue>
          <ComboboxChipsInput
            id="source-tasks"
            placeholder={atLimit ? `最多关联 ${MAX_SOURCE_TASKS} 个任务` : "搜索任务 ID、描述或目标"}
            disabled={atLimit}
          />
        </ComboboxChips>
        <ComboboxContent anchor={anchor} portalContainer={portalContainer}>
          <ComboboxEmpty>没有匹配的任务</ComboboxEmpty>
          <ComboboxList>
            {(taskID) => {
              const task = tasksByID.get(taskID);
              return (
                <ComboboxItem key={taskID} value={taskID} disabled={atLimit && !value.includes(taskID)}>
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">
                        #{taskID} · {task?.description ?? "未知任务"}
                      </p>
                      {task?.goal && <p className="text-muted-foreground truncate text-xs">{task.goal}</p>}
                    </div>
                    {task && <StatusBadge domain="task" value={task.status} />}
                  </div>
                </ComboboxItem>
              );
            }}
          </ComboboxList>
          <TablePagination
            page={sourcePage}
            pageSize={20}
            pageSizeOptions={[20]}
            total={sourceTotal}
            onPageChange={setSourcePage}
            onPageSizeChange={() => {}}
          />
        </ComboboxContent>
      </Combobox>
    </>
  );
}

// CategoryPicker 是新建任务里的单选分类选择器：可搜索已有分类；输入库里没有的名称后
// 回车（或点下拉里的「创建」）即时新建分类并选中，选中项以可移除的 tag 展示。分类是
// 全局资源，这里即时创建与「分类管理」里手动新建等价。只允许一个分类。
function CategoryPicker({
  categories,
  value,
  onValueChange,
  onCategoryCreated,
  portalContainer,
}: {
  categories: TaskCategory[];
  value?: number;
  onValueChange: (categoryID?: number) => void;
  onCategoryCreated: () => void;
  portalContainer?: React.RefObject<HTMLElement | null>;
}) {
  const anchor = useComboboxAnchor();
  const [inputValue, setInputValue] = React.useState("");
  const [creating, setCreating] = React.useState(false);
  // 新建的分类要等父层重新拉取才回流到 categories，先本地留一份，避免选中的 chip 和
  // 下拉在这段窗口里显示成「未知分类」。
  const [localExtra, setLocalExtra] = React.useState<TaskCategory[]>([]);

  const allCategories = React.useMemo(() => {
    const byID = new Map<number, TaskCategory>();
    for (const category of categories) byID.set(category.id, category);
    for (const category of localExtra) if (!byID.has(category.id)) byID.set(category.id, category);
    return [...byID.values()];
  }, [categories, localExtra]);

  const byID = React.useMemo(() => new Map(allCategories.map((c) => [String(c.id), c])), [allCategories]);
  const categoryIDs = React.useMemo(() => allCategories.map((c) => String(c.id)), [allCategories]);
  const selectedIDs = value != null ? [String(value)] : [];

  const trimmed = inputValue.trim();
  const lower = trimmed.toLowerCase();
  // 与 base-ui 默认子串过滤保持一致，用来判断「有没有相关分类」。
  const matchCount = trimmed
    ? allCategories.filter((c) => c.name.toLowerCase().includes(lower)).length
    : allCategories.length;

  const createAndSelect = async () => {
    if (!trimmed || creating) return;
    // 精确同名已存在则直接选中，不重复创建。
    const existing = allCategories.find((c) => c.name.toLowerCase() === lower);
    if (existing) {
      onValueChange(existing.id);
      setInputValue("");
      return;
    }
    setCreating(true);
    try {
      const created = await api.createTaskCategory(trimmed);
      setLocalExtra((prev) => [...prev, created]);
      onValueChange(created.id);
      setInputValue("");
      onCategoryCreated();
      toast.success(`已创建分类「${created.name}」`);
    } catch (e) {
      toast.error(`创建分类失败：${(e as Error).message}`);
    } finally {
      setCreating(false);
    }
  };

  return (
    <Combobox
      items={categoryIDs}
      itemToStringLabel={(id) => byID.get(id)?.name ?? id}
      multiple
      value={selectedIDs}
      onValueChange={(next: string[]) => {
        // 单选：取最新选中的一个；移除 chip（清空）则回到未分类。
        const last = next[next.length - 1];
        onValueChange(last ? Number(last) : undefined);
        setInputValue("");
      }}
      inputValue={inputValue}
      onInputValueChange={setInputValue}
    >
      <ComboboxChips ref={anchor}>
        <ComboboxValue>
          {selectedIDs.map((id) => (
            <ComboboxChip key={id}>{byID.get(id)?.name ?? "未知分类"}</ComboboxChip>
          ))}
        </ComboboxValue>
        <ComboboxChipsInput
          id="task-category"
          placeholder={selectedIDs.length ? "" : "搜索或新建分类"}
          className="basis-16"
          onKeyDown={(e) => {
            // 完全无匹配时回车 = 创建；有匹配项时保留 base-ui 的「回车选中高亮项」。
            if (
              e.key === "Enter" &&
              !e.ctrlKey &&
              !e.metaKey &&
              !e.nativeEvent.isComposing &&
              matchCount === 0 &&
              trimmed
            ) {
              e.preventDefault();
              void createAndSelect();
            }
          }}
        />
      </ComboboxChips>
      <ComboboxContent anchor={anchor} portalContainer={portalContainer}>
        <ComboboxList>
          {(id: string) => (
            <ComboboxItem key={id} value={id}>
              {byID.get(id)?.name ?? id}
            </ComboboxItem>
          )}
        </ComboboxList>
        {matchCount === 0 &&
          (trimmed ? (
            <Button
              type="button"
              variant="ghost"
              disabled={creating}
              onClick={() => void createAndSelect()}
              className="h-auto w-full justify-start px-2 py-2 text-left whitespace-normal wrap-anywhere"
            >
              {creating ? <Spinner className="size-4" /> : <PlusIcon className="size-4" />}
              创建分类「{trimmed}」
            </Button>
          ) : (
            <div className="px-2 py-2 text-sm text-muted-foreground">输入名称以搜索或创建分类</div>
          ))}
      </ComboboxContent>
    </Combobox>
  );
}

const COMPANY_SCOPE_LABELS: Record<string, string> = {
  domain: "域名",
  ip: "IP",
  cidr: "CIDR",
  icp: "ICP",
  keyword: "关键词",
};

function companyScopeSummary(company: Company): string {
  const rows = company.scope ?? [];
  if (rows.length === 0) return "未配置资产范围";
  const preview = rows.slice(0, 3).map((row) => {
    const value = row.raw || row.value || row.domain || row.net || "";
    return `${COMPANY_SCOPE_LABELS[row.kind] ?? row.kind}：${value}`;
  });
  return `${preview.join(" · ")}${rows.length > preview.length ? ` · 另 ${rows.length - preview.length} 条` : ""}`;
}

function CompanyPicker({
  companies,
  value,
  onValueChange,
  portalContainer,
}: {
  companies: Company[];
  value: number[];
  onValueChange: (value: number[]) => void;
  portalContainer?: React.RefObject<HTMLElement | null>;
}) {
  const anchor = useComboboxAnchor();
  const companiesByID = React.useMemo(
    () => new Map(companies.map((company) => [String(company.id), company])),
    [companies],
  );
  const companyIDs = React.useMemo(() => companies.map((company) => String(company.id)), [companies]);
  const selectedIDs = React.useMemo(() => value.map(String), [value]);

  return (
    <Combobox
      items={companyIDs}
      itemToStringLabel={(companyID) => {
        const company = companiesByID.get(companyID);
        return company ? `${company.name} ${companyScopeSummary(company)}` : companyID;
      }}
      multiple
      value={selectedIDs}
      onValueChange={(next) => onValueChange(next.map(Number).filter(Number.isFinite))}
    >
      <ComboboxChips ref={anchor}>
        <ComboboxValue>
          {selectedIDs.map((companyID) => (
            <ComboboxChip key={companyID}>{companiesByID.get(companyID)?.name ?? `企业 #${companyID}`}</ComboboxChip>
          ))}
        </ComboboxValue>
        <ComboboxChipsInput id="task-companies" placeholder="搜索企业名称或资产范围" />
      </ComboboxChips>
      <ComboboxContent anchor={anchor} portalContainer={portalContainer}>
        <ComboboxEmpty>没有匹配的企业</ComboboxEmpty>
        <ComboboxList>
          {(companyID) => {
            const company = companiesByID.get(companyID);
            return (
              <ComboboxItem key={companyID} value={companyID}>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 flex-1 truncate font-medium">{company?.name ?? `企业 #${companyID}`}</span>
                    <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                      {company?.asset_count ?? 0} 个资产
                    </span>
                  </div>
                  {company && (
                    <span className="text-muted-foreground truncate text-xs" title={companyScopeSummary(company)}>
                      {companyScopeSummary(company)}
                    </span>
                  )}
                </div>
              </ComboboxItem>
            );
          }}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

const STEPS = ["任务信息", "执行配置", "确认任务"] as const;
type Step = 0 | 1 | 2;

function ReviewSection({ title, rows, edit }: {
  title: string;
  rows: [string, string | undefined][];
  edit: () => void;
}) {
  return (
    <section>
      <div className="mb-2 flex items-center justify-between">
        <h3 className="font-semibold">{title}</h3>
        <Button type="button" variant="ghost" size="sm" aria-label={`修改${title}`} onClick={edit}>
          <PencilLineIcon data-icon="inline-start" />修改
        </Button>
      </div>
      <dl className="divide-y rounded-lg border px-4">
        {rows.map(([label, value]) => value && (
          <div key={label} className="grid grid-cols-[6rem_minmax(0,1fr)] gap-3 py-2.5 sm:grid-cols-[8rem_minmax(0,1fr)]">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="whitespace-pre-wrap wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function TaskLauncher({ onClose }: { onClose: (createdId?: string) => void }) {
  const [step, setStep] = React.useState<Step>(0);
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [categories, setCategories] = React.useState<TaskCategory[]>([]);
  const [profileError, setProfileError] = React.useState("");
  const [loadingProfiles, setLoadingProfiles] = React.useState(true);
  const [companyError, setCompanyError] = React.useState("");
  const [loadingCompanies, setLoadingCompanies] = React.useState(false);
  const [submitError, setSubmitError] = React.useState(""),
    [uploadError, setUploadError] = React.useState("");
  const busy = React.useRef(false),
    profileRequest = React.useRef(0),
    companyRequest = React.useRef(0),
    categoryRequest = React.useRef(0);
  React.useEffect(
    () => () => {
      profileRequest.current++;
      companyRequest.current++;
      categoryRequest.current++;
    },
    [],
  );
  const [categoryError, setCategoryError] = React.useState("");
  const [loadingCategories, setLoadingCategories] = React.useState(false);
  const [name, setName] = React.useState("");
  const [categoryID, setCategoryID] = React.useState<number | undefined>(undefined);
  const [description, setDescription] = React.useState("");
  const [goal, setGoal] = React.useState("");
  const [creationMode, setCreationMode] = React.useState<CreationMode>("manual");
  const [autoScenario, setAutoScenario] = React.useState<AutoScenario>("default");
  const [addressDraft, setAddressDraft] = React.useState("");
  const [selectedAddress, setSelectedAddress] = React.useState("");
  const [reportSeverities, setReportSeverities] = React.useState<ReportSeverity[]>(
    () => REPORT_SEVERITIES.map(({ value }) => value),
  );
  const [profiles, setProfiles] = React.useState<LLMProfile[]>([]);
  const [companies, setCompanies] = React.useState<Company[]>([]);
  const [sourceTaskIDs, setSourceTaskIDs] = React.useState<string[]>([]);
  const [companyIDs, setCompanyIDs] = React.useState<number[]>([]);
  const [assetIDs] = React.useState<number[]>([]);
  const [llmProfileIDs, setLLMProfileIDs] = React.useState<string[]>([]);
  const [creating, setCreating] = React.useState(false);
  const [timeoutMin, setTimeoutMin] = React.useState(""); // 任务级超时(分钟);空/0 = 不限时
  const [heartbeatMin, setHeartbeatMin] = React.useState("10"); // planner 心跳(分钟);默认10,下限10(与后端一致)
  const [seedFirstIntent, setSeedFirstIntent] = React.useState(false); // 创建时下发种子意图,worker 免等首轮 planner 直接开跑;默认关闭,走标准先规划再执行
  const [commandGateMode, setCommandGateMode] = React.useState<TaskGateMode>("off");
  const [goalOperator, setGoalOperator] = React.useState<GoalOperator>("AND");
  const [coverageEnabled, setCoverageEnabled] = React.useState(true); // 资产覆盖度功能;默认开。关闭=不计算/展示覆盖度、不累积范围、隐藏范围类工具(company 关联不受影响)
  // 方式1 文件上传:建任务前把文件暂存到 drafts/<draftId>/uploads/,拿回绝对路径追加进描述。
  const [uploading, setUploading] = React.useState(false);
  const [uploadNames, setUploadNames] = React.useState<string[]>([]);
  const [attachments, setAttachments] = React.useState<ChatAttachment[]>([]);
  const draftIdRef = React.useRef<string>("");
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const dialogRef = React.useRef<HTMLDivElement>(null);
  const bodyRef = React.useRef<HTMLDivElement>(null);
  const opener = React.useRef<HTMLElement | null>(null);
  const isManual = creationMode === "manual";
  const addresses = addressLines(addressDraft);
  const invalidAddressLine = addresses.some((address) => address.length > 2048 || /\s/.test(address));
  const taskAddress = addresses.length === 1 ? addresses[0] : selectedAddress;
  const canCreate = isManual
    ? Boolean(description.trim() && goal.trim())
    : Boolean(taskAddress && !invalidAddressLine && reportSeverities.length);

  const loadCategories = React.useCallback(async () => {
    const version = ++categoryRequest.current;
    setLoadingCategories(true);
    setCategoryError("");
    try {
      const result = await api.taskCategories();
      if (version === categoryRequest.current) setCategories(result);
    } catch {
      if (version === categoryRequest.current) setCategoryError("分类读取失败，已有选择已保留。");
    } finally {
      if (version === categoryRequest.current) setLoadingCategories(false);
    }
  }, []);
  const loadProfiles = React.useCallback(async () => {
    const version = ++profileRequest.current;
    setLoadingProfiles(true);
    setProfileError("");
    try {
      const result = await api.llmProfiles();
      if (version === profileRequest.current) setProfiles(result);
    } catch {
      if (version === profileRequest.current) setProfileError("模型配置读取失败，已有选择已保留。");
    } finally {
      if (version === profileRequest.current) setLoadingProfiles(false);
    }
  }, []);
  const loadCompanies = React.useCallback(async () => {
    const version = ++companyRequest.current;
    setLoadingCompanies(true);
    setCompanyError("");
    try {
      const result = await api.companies();
      if (version === companyRequest.current) setCompanies(result);
    } catch {
      if (version === companyRequest.current) setCompanyError("企业列表读取失败，已有选择已保留。");
    } finally {
      if (version === companyRequest.current) setLoadingCompanies(false);
    }
  }, []);
  React.useEffect(() => {
    void loadProfiles();
    void loadCategories();
  }, [loadProfiles, loadCategories]);
  React.useEffect(() => {
    if (step === 1 && settingsOpen) void loadCompanies();
  }, [step, settingsOpen, loadCompanies]);
  async function pickFiles(files: FileList | null) {
    if (!files || files.length === 0 || busy.current || uploading) return;
    // crypto.randomUUID 仅在安全上下文可用(https/localhost);经 IP+http 访问时降级。
    if (!draftIdRef.current) {
      draftIdRef.current =
        globalThis.crypto?.randomUUID?.() ?? `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    }
    busy.current = true;
    setUploading(true);
    setUploadError("");
    setUploadNames(Array.from(files, (file) => file.name));
    try {
      const r = await api.chatUpload("staging", draftIdRef.current, Array.from(files));
      setDescription((prev) => appendUploads(prev, r.attachments));
      setAttachments((prev) => [...prev, ...r.attachments]);
      setUploadNames([]);
    } catch (e) {
      setUploadError("上传失败：" + (e as Error).message);
    } finally {
      busy.current = false;
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = ""; // allow re-picking the same file
    }
  }

  const timeoutSec = Math.max(0, Math.floor(Number(timeoutMin) || 0)) * 60;
  const heartbeatSec = Math.max(10, Math.floor(Number(heartbeatMin) || 10)) * 60;

  async function createTask() {
    if (step !== 2 || busy.current) return;
    setSubmitError("");
    if (!canCreate) {
      setSubmitError(isManual ? "请填写任务描述和目标" : "请确认本任务使用的地址，并选择至少一个上报级别。");
      return;
    }
    if (sourceTaskIDs.length > MAX_SOURCE_TASKS) {
      toast.error(`最多关联 ${MAX_SOURCE_TASKS} 个来源任务`);
      return;
    }
    busy.current = true;
    setCreating(true);
    try {
      const task = await api.createTask({
        autoScenario: isManual ? undefined : autoScenario,
        targetAddress: isManual ? undefined : taskAddress,
        reportSeverities: isManual ? undefined : reportSeverities,
        name: isManual ? name.trim() : undefined,
        categoryId: categoryID,
        description: isManual ? description.trim() : "",
        goal: isManual ? goal.trim() : "",
        llmProfileIds: llmProfileIDs.map(Number),
        sourceTaskIds: sourceTaskIDs,
        companyIds: companyIDs,
        assetIds: assetIDs,
        timeoutSeconds: timeoutSec,
        seedFirstIntent: isManual && seedFirstIntent,
        planHeartbeatSeconds: heartbeatSec,
        coverageEnabled,
        goalOperator,
        commandGateMode,
      });
      toast.success("任务已创建");
      onClose(task.id);
    } catch (e) {
      setSubmitError("创建失败：" + (e as Error).message);
      busy.current = false;
      setCreating(false);
    }
  }

  function goTo(next: Step) {
    if (busy.current || (next > step && !canCreate)) return;
    setSubmitError("");
    setStep(next);
    bodyRef.current?.scrollTo(0, 0);
    bodyRef.current?.focus({ preventScroll: true });
  }

  function advance() {
    if (step === 0) goTo(1);
    else if (step === 1) goTo(2);
  }

  const categoryName = categoryID == null ? undefined : categories.find((item) => item.id === categoryID)?.name || `#${categoryID}`;
  const customSettingsCount = [
    sourceTaskIDs.length > 0,
    companyIDs.length > 0,
    Number(timeoutMin) > 0,
    Number(heartbeatMin) > 10,
    isManual && seedFirstIntent,
    !coverageEnabled,
  ].filter(Boolean).length;

  return (
    <Dialog open onOpenChange={(next) => { if (!next && !busy.current) onClose(); }}>
      <DialogContent
        ref={dialogRef}
        className="task-wizard flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(740px,calc(100%-2rem))]"
        showCloseButton={!creating && !uploading}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
          bodyRef.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          opener.current?.focus({ preventScroll: true });
        }}
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          if (dialogRef.current?.querySelector('[role="combobox"][aria-expanded="true"]')) event.preventDefault();
        }}
      >
        <DialogHeader className="shrink-0">
          <DialogTitle className="px-5 pt-5 text-lg font-semibold sm:px-7 sm:pt-6">新建任务</DialogTitle>
          <DialogDescription className="sr-only">填写任务信息，配置执行选项，核对后确认创建。</DialogDescription>
          <ol className="task-steps" aria-label="创建进度">
            {STEPS.map((title, index) => (
              <li key={title} aria-current={step === index ? "step" : undefined} data-complete={index < step}>
                <span className="task-step-index" aria-hidden="true">
                  {index < step ? <CheckIcon className="size-4" /> : index + 1}
                </span>
                {title}
              </li>
            ))}
          </ol>
        </DialogHeader>
        <div
          role="form"
          aria-label="新建任务"
          className="flex min-h-0 flex-col"
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing) return;
            if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
            if (!(event.target instanceof HTMLElement) || event.target.closest('[role="dialog"]') !== dialogRef.current) return;
            event.preventDefault();
            if (!event.repeat) advance();
          }}
        >
          <div
            ref={bodyRef}
            tabIndex={-1}
            role="region"
            aria-label={`第 ${step + 1} 步，${STEPS[step]}`}
            className="task-wizard-body min-h-0 overflow-y-auto overscroll-contain outline-none"
          >
            {step === 0 && (
              <div className="task-editor">
                <TaskOptionGroup
                  legend="创建方式"
                  value={creationMode}
                  options={CREATION_MODES}
                  onChange={(mode) => {
                    setCreationMode(mode);
                    setSubmitError("");
                  }}
                  disabled={creating}
                  variant="mode"
                  className="grid-flow-col justify-start"
                />
                <FieldGroup className="gap-5">
                  {isManual && (
                    <TaskTemplateLibrary
                      draftDescription={attachments.length ? description.split(UPLOAD_MARKER, 1)[0] : description}
                      draftGoal={goal}
                      disabled={creating || uploading}
                      onApply={(template) => {
                        setDescription(attachments.length ? appendUploads(template.description, attachments) : template.description);
                        setGoal(template.goal);
                        dialogRef.current?.querySelector<HTMLElement>("#description")?.focus();
                      }}
                    />
                  )}
                  <div className="grid min-w-0 gap-4 @lg/field-group:grid-cols-2">
                    {isManual && (
                      <Field className="min-w-0">
                        <FieldLabel htmlFor="name">任务名称 <span className="text-muted-foreground">可选</span></FieldLabel>
                        <Input
                          id="name"
                          className="h-10"
                          value={name}
                          onChange={(event) => setName(event.target.value)}
                          placeholder="输入便于识别的名称"
                        />
                      </Field>
                    )}
                    <Field className={isManual ? "min-w-0" : "col-span-full min-w-0"}>
                      <FieldLabel htmlFor="task-category">任务分类 <span className="text-muted-foreground">可选</span></FieldLabel>
                      <CategoryPicker
                        categories={categories}
                        value={categoryID}
                        onValueChange={setCategoryID}
                        onCategoryCreated={() => void loadCategories()}
                        portalContainer={dialogRef}
                      />
                      {loadingCategories && (
                        <p role="status" className="text-sm text-muted-foreground">
                          正在读取分类…
                        </p>
                      )}
                      {categoryError && (
                        <p role="alert" className="text-sm text-destructive">
                          {categoryError}
                          <Button type="button" size="sm" variant="ghost" onClick={() => void loadCategories()}>
                            重试
                          </Button>
                        </p>
                      )}
                    </Field>
                  </div>
                  {isManual ? (
                    <>
                      <Field>
                        <div className="flex items-center justify-between gap-2">
                          <FieldLabel htmlFor="description">任务描述</FieldLabel>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={creating || uploading}
                            onClick={() => fileInputRef.current?.click()}
                          >
                            {uploading ? <Spinner data-icon="inline-start" /> : <PaperclipIcon data-icon="inline-start" />}
                            添加附件
                          </Button>
                        </div>
                        <Textarea
                          id="description"
                          className="min-h-24 resize-y"
                          required
                          value={description}
                          onChange={(event) => setDescription(event.target.value)}
                          placeholder="描述任务背景、范围和需要完成的工作"
                        />
                        <input
                          ref={fileInputRef}
                          type="file"
                          multiple
                          hidden
                          onChange={(event) => void pickFiles(event.target.files)}
                        />
                        {uploadError && <p role="alert" className="text-sm text-destructive">{uploadError}</p>}
                        {uploading && <p role="status" className="text-sm text-muted-foreground">正在上传 {uploadNames.join("、")}…</p>}
                        {attachments.length > 0 && (
                          <ul aria-label="已上传附件" className="flex flex-wrap gap-2">
                            {attachments.map((attachment, index) => (
                              <li key={attachment.path + ":" + index} className="max-w-full break-all rounded-md border px-2 py-1 text-xs">
                                {attachment.name} · {fmtBytes(attachment.size)}
                              </li>
                            ))}
                          </ul>
                        )}
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="goal">完成目标</FieldLabel>
                        <InputGroup>
                          <InputGroupTextarea
                            id="goal"
                            className="min-h-16"
                            required
                            value={goal}
                            onChange={(event) => setGoal(event.target.value)}
                            placeholder="填写可核验的预期结果"
                          />
                          <InputGroupAddon align="block-end" className="justify-end">
                            <GoalCompletionControl value={goalOperator} onChange={setGoalOperator} disabled={creating} />
                          </InputGroupAddon>
                        </InputGroup>
                      </Field>
                    </>
                  ) : (
                    <>
                      <div className="grid min-w-0 grid-cols-1 gap-3">
                        <Field>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <FieldLabel htmlFor="target-address">目标地址</FieldLabel>
                            <span id="target-address-hint" className="text-xs text-muted-foreground">
                              {addresses.length > 1 ? `共 ${addresses.length} 个地址，选择一个用于本次任务` : "每行一个地址"}
                            </span>
                          </div>
                          <Textarea
                            id="target-address"
                            className="min-h-32 min-w-0 resize-y p-3 leading-relaxed placeholder:text-muted-foreground/70"
                            required
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            value={addressDraft}
                            aria-describedby={invalidAddressLine ? "target-address-error" : "target-address-hint"}
                            aria-invalid={invalidAddressLine}
                            onChange={(event) => {
                              const draft = event.target.value;
                              setAddressDraft(draft);
                              setSelectedAddress((previous) => addressLines(draft).includes(previous) ? previous : "");
                              setSubmitError("");
                            }}
                            placeholder={"https://example.com\nhttps://example.org"}
                          />
                          {invalidAddressLine && (
                            <p id="target-address-error" role="alert" className="text-sm text-destructive">
                              地址中不能有空格，每行最多 2048 个字符。
                            </p>
                          )}
                        </Field>
                        {addresses.length > 1 && !invalidAddressLine && (
                          <TaskOptionGroup
                            legend="本任务使用的地址"
                            value={selectedAddress}
                            options={addresses.map((address) => ({ value: address, label: address }))}
                            onChange={(address) => {
                              setSelectedAddress(address);
                              setSubmitError("");
                            }}
                            disabled={creating}
                            variant="list"
                            className="max-h-44 overflow-x-hidden overflow-y-auto"
                          />
                        )}
                      </div>
                      <TaskOptionGroup
                        legend="自动场景"
                        value={autoScenario}
                        options={AUTO_SCENARIOS}
                        onChange={setAutoScenario}
                        disabled={creating}
                        variant="scenario"
                        className="grid-cols-3"
                      />
                      <FieldSet className="gap-1" aria-describedby="report-severity-hint">
                        <FieldLegend variant="label">上报级别</FieldLegend>
                        <div className="flex flex-wrap gap-x-4 gap-y-1">
                          {REPORT_SEVERITIES.map(({ value, label }) => (
                            <FieldLabel key={value} htmlFor={"report-severity-" + value} className="task-severity">
                              <Checkbox
                                id={"report-severity-" + value}
                                checked={reportSeverities.includes(value)}
                                disabled={creating}
                                onCheckedChange={(checked) => setReportSeverities((previous) => (
                                  checked === true
                                    ? REPORT_SEVERITIES.map((item) => item.value).filter((item) => item === value || previous.includes(item))
                                    : previous.filter((item) => item !== value)
                                ))}
                              />
                              {label}
                            </FieldLabel>
                          ))}
                        </div>
                        <FieldDescription id="report-severity-hint">
                          {reportSeverities.length ? "未选级别仍可记录为事实。" : "请至少选择一个上报级别。"}
                        </FieldDescription>
                      </FieldSet>
                    </>
                  )}
                </FieldGroup>
              </div>
            )}
            {step === 1 && (
              <FieldGroup className="gap-6">
                <Field className="min-w-0">
                  <FieldLabel htmlFor="llm-profiles">LLM 配置链</FieldLabel>
                  <TaskLLMProfileChain
                    profiles={profiles}
                    value={llmProfileIDs}
                    onValueChange={setLLMProfileIDs}
                    inputId="llm-profiles"
                    portalContainer={dialogRef}
                    disabled={creating}
                  />
                  {loadingProfiles && <p role="status" className="text-sm text-muted-foreground">正在读取模型配置…</p>}
                  {profileError && (
                    <p role="alert" className="text-sm text-destructive">
                      {profileError}
                      <Button type="button" size="sm" variant="ghost" onClick={() => void loadProfiles()}>
                        重试
                      </Button>
                    </p>
                  )}
                  {llmProfileIDs.length > 0 && (
                    <FieldDescription>首项为当前模型，明确额度不足时按顺序切换。</FieldDescription>
                  )}
                </Field>
                <TaskOptionGroup
                  legend="模型审计拦截策略"
                  value={commandGateMode}
                  options={TASK_GATE_OPTIONS}
                  onChange={setCommandGateMode}
                  disabled={creating}
                  description={`任务策略优先于全局设置。${AUDIT_DESCRIPTIONS[commandGateMode]}`}
                  className="grid-cols-3"
                />
                <Collapsible open={settingsOpen} onOpenChange={setSettingsOpen} className="rounded-lg border">
                  <CollapsibleTrigger asChild>
                    <Button type="button" variant="ghost" className="group h-12 w-full justify-start px-3">
                      <SlidersHorizontalIcon data-icon="inline-start" />
                      更多任务设置
                      <span className="ml-auto text-xs text-muted-foreground">
                        {customSettingsCount ? `已调整 ${customSettingsCount} 项` : "可选"}
                      </span>
                      <ChevronRightIcon data-icon="inline-end" className="group-data-[state=open]:rotate-90" />
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="p-4">
                    <FieldGroup>
                      <Field>
                        <FieldLabel htmlFor="source-tasks">关联任务</FieldLabel>
                        <SourceTaskPicker
                          tasks={[]}
                          value={sourceTaskIDs}
                          onValueChange={setSourceTaskIDs}
                          portalContainer={dialogRef}
                        />
                        <FieldDescription>
                          最多关联 {MAX_SOURCE_TASKS}{" "}
                          个任务。实时只读继承所选任务的持久化黑板、资产范围及相关流量；新任务写入独立黑板。
                        </FieldDescription>
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="task-companies">关联企业资产范围</FieldLabel>
                        <CompanyPicker
                          companies={companies}
                          value={companyIDs}
                          onValueChange={setCompanyIDs}
                          portalContainer={dialogRef}
                        />
                        {loadingCompanies && <p role="status" className="text-sm text-muted-foreground">正在读取企业列表…</p>}
                        {companyError && (
                          <p role="alert" className="text-sm text-destructive">
                            {companyError}
                            <Button type="button" size="sm" variant="ghost" onClick={() => void loadCompanies()}>
                              重试
                            </Button>
                          </p>
                        )}
                        <FieldDescription>
                          创建任务时会将所选企业当前已有资产加入“测试资产”，并将域名、IP、CIDR、ICP 和企业关键词提供给 Agent
                          作为范围上下文；不会自动生成意图或强制改变执行目标。
                        </FieldDescription>
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="timeout-min">任务超时（分钟，可选）</FieldLabel>
                        <Input
                          id="timeout-min"
                          type="number"
                          min={0}
                          className="w-40"
                          placeholder="留空 = 不限时"
                          value={timeoutMin}
                          onChange={(e) => setTimeoutMin(e.target.value)}
                        />
                        <FieldDescription>
                          到点后触发优雅收尾（各 agent 写回 + planner 终局判定），任务进入 timeout 终态。
                        </FieldDescription>
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="heartbeat-min">Planner 心跳（分钟）</FieldLabel>
                        <Input
                          id="heartbeat-min"
                          type="number"
                          min={10}
                          className="w-40"
                          placeholder="默认 10"
                          value={heartbeatMin}
                          onChange={(e) => setHeartbeatMin(e.target.value)}
                        />
                        <FieldDescription>
                          距上轮规划结束/任务开始满该时长且期间无触发，自动触发一轮规划（兜底卡死 + 唤醒去监督在跑的
                          worker）。下限 10 分钟。
                        </FieldDescription>
                      </Field>

                      <Collapsible>
                        <CollapsibleTrigger
                          id="advanced-settings"
                          className="group flex w-full items-center gap-2 border-t pt-4 text-sm font-medium"
                        >
                          <ChevronRightIcon className="text-muted-foreground size-4 transition-transform group-data-[state=open]:rotate-90" />
                          高级设置
                          <span className="text-muted-foreground ml-auto text-xs font-normal">{isManual ? "首个意图 · 覆盖度" : "覆盖度"}</span>
                        </CollapsibleTrigger>
                        <CollapsibleContent className="grid gap-5 pt-5">
                          {isManual && <div className="grid gap-2">
                            <label htmlFor="seed-first-intent" className="flex items-center gap-2 text-sm">
                              <Checkbox
                                id="seed-first-intent"
                                checked={seedFirstIntent}
                                onCheckedChange={(v) => setSeedFirstIntent(!!v)}
                              />
                              直接下发首个意图（描述+目标）
                            </label>
                            <p className="text-muted-foreground text-xs">
                              开启后先完成约束提取和目标保存，再把「描述+目标」作为首条意图交给 Worker，跑完再由 Planner
                              接手判定/补充。CTF 等常一个 work 直接解决的场景推荐开启；关闭则走标准的先规划再执行。
                            </p>
                          </div>}
                          <div className="grid gap-2">
                            <label htmlFor="coverage-enabled" className="flex items-center gap-2 text-sm">
                              <Checkbox
                                id="coverage-enabled"
                                checked={coverageEnabled}
                                onCheckedChange={(v) => setCoverageEnabled(!!v)}
                              />
                              资产覆盖度功能
                            </label>
                            <p className="text-muted-foreground text-xs">
                              默认开启：计算并展示测试覆盖度、态势图显示测试进度、自动累积测试范围。关闭后不再计算/展示覆盖度，
                              态势图仅展示资产不显示进度，agent 也不再获得范围类工具。关闭不影响「关联企业资产范围」。
                            </p>
                          </div>
                        </CollapsibleContent>
                      </Collapsible>
                    </FieldGroup>
                  </CollapsibleContent>
                </Collapsible>
              </FieldGroup>
            )}
            {step === 2 && (
              <fieldset disabled={creating} className="grid min-w-0 gap-5">
                <ReviewSection
                  title={STEPS[0]}
                  edit={() => goTo(0)}
                  rows={isManual ? [
                    ["创建方式", "手动填写"],
                    ["任务分类", categoryName],
                    ["任务名称", name.trim()],
                    ["任务描述", description.trim()],
                    ["完成目标", goal.trim()],
                    ["目标条件", goalOperator === "AND" ? "全部达成（AND）" : "任一达成（OR）"],
                    ["附件", attachments.map((file) => file.name).join("、")],
                  ] : [
                    ["创建方式", "自动场景"],
                    ["任务分类", categoryName],
                    ["目标地址", taskAddress],
                    ["自动场景", AUTO_SCENARIOS.find((option) => option.value === autoScenario)?.label],
                    ["上报级别", REPORT_SEVERITIES.filter((item) => reportSeverities.includes(item.value)).map((item) => item.label).join("、")],
                  ]}
                />
                <ReviewSection
                  title={STEPS[1]}
                  edit={() => goTo(1)}
                  rows={[
                    ["LLM 配置链", llmProfileIDs.map((id) => profiles.find((item) => item.id === id)?.name || `#${id}`).join(" → ") || "跟随 Agent 或全局配置"],
                    ["模型审计", taskGateLabels[commandGateMode]],
                    ["关联任务", sourceTaskIDs.map((id) => `#${id}`).join("、")],
                    ["关联企业", companyIDs.map((id) => companies.find((item) => item.id === id)?.name || `#${id}`).join("、")],
                    ["任务超时", timeoutSec ? `${timeoutSec / 60} 分钟` : "不限时"],
                    ["Planner 心跳", `${heartbeatSec / 60} 分钟`],
                    ["直接下发首个意图", isManual && seedFirstIntent ? "开启" : undefined],
                    ["资产覆盖度", coverageEnabled ? "开启" : "关闭"],
                  ]}
                />
              </fieldset>
            )}
          </div>
          <DialogFooter className="m-0 shrink-0 flex-row flex-wrap items-center justify-between gap-2 bg-popover px-5 py-4 sm:justify-between sm:px-7">
            {submitError && <p role="alert" className="max-h-20 w-full overflow-auto wrap-anywhere text-sm text-destructive">{submitError}</p>}
            <Button
              type="button"
              variant="ghost"
              disabled={uploading || creating}
              onClick={() => { if (step === 0) onClose(); else goTo(step === 1 ? 0 : 1); }}
            >
              {step > 0 && <ArrowLeftIcon data-icon="inline-start" />}
              {step === 0 ? "取消" : "上一步"}
            </Button>
            {step === 2 ? (
              <Button type="button" key="confirm" className="task-create-button" disabled={!canCreate || creating} onClick={() => void createTask()}>
                {creating ? <Spinner data-icon="inline-start" /> : <CheckIcon data-icon="inline-start" />}
                {creating ? "正在创建…" : "确认创建"}
              </Button>
            ) : (
              <Button type="button" key={step} className="task-create-button" disabled={!canCreate || uploading} onClick={advance} aria-keyshortcuts="Control+Enter Meta+Enter">
                下一步<ArrowRightIcon data-icon="inline-end" />
              </Button>
            )}
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
