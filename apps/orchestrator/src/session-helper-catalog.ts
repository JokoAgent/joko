import { createHash, createHmac } from "node:crypto";
import type { RuntimeServer, RuntimeTool } from "./session-helper-runtime-catalog.js";
import { INDEPENDENT_CONTROLS } from "./session-helper-control-entries.js";

type Tool = {
  readonly name: string;
  readonly category: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly readOnly: boolean;
};

const DOMAINS = {
  application: "Application and diagnostics",
  appearance: "Appearance and fonts",
  models: "Models and providers",
  teammates: "Teammates",
  automations: "Schedules and routines",
  projects: "Projects and workspaces",
  tasks: "Tasks, inbox and history",
  "groups-and-sharing": "Groups and shared tasks",
  devices: "Authorized computers and remote control",
  "tools-and-extensions": "Tools and terminals",
  "media-and-input": "Voice and input",
  "runtimes-and-storage": "Runtimes, imports and storage",
  "accounts-and-mobile": "Connections and mobile preferences"
} as const;

type Domain = keyof typeof DOMAINS;
export interface Control {
  key: string;
  domain: Domain;
  title: string;
  summary: string;
  names: readonly string[];
  terms: string;
  provider?: string;
  location?: string;
  section?: string;
  settingsQuery?: string;
}

const GROUPS: readonly Control[] = [
  {
    key: "tasks.projects", domain: "tasks", title: "Registered projects",
    summary: "Find, create or restore projects. Read and edit names, icons, directories and notifications, or remove a project from the sidebar.",
    names: ["list_projects", "rename_project", "remove_project", "create_project", "get_project_info", "get_project_icon", "update_project_info"],
    terms: "项目列表 项目目录 项目路径 空项目 查询项目 任务电脑 项目别名 项目改名 移除项目 恢复项目 创建项目 添加项目 项目资料 项目图标 额外目录 项目静音 项目通知 project path directory alias rename remove restore create register profile icon mute notifications directories"
  },
  {
    key: "models.available", domain: "models", title: "Available models and groups",
    summary: "Find selectable models, groups and providers, cached quota windows, defaults and recent measured activity.",
    names: ["list_available_models"], terms: "可用模型 模型目录 模型组 查询模型 有哪些模型 模型列表 模型额度 模型使用 供应商 近期用量 model catalog usage quota"
  },
  {
    key: "tasks.inbox", domain: "tasks", title: "Task inbox",
    summary: "Check pending, unread, working and snoozed tasks. Mark a task as complete.",
    names: ["list_tasks", "complete_sessions"],
    terms: "收件箱 待处理 待办 卡住 报错 未读 需关注 正在跑 任务列表 完成任务 标记完成 pending needs attention working stuck"
  },
  {
    key: "tasks.turn-notification", domain: "tasks", title: "Current turn notifications",
    summary: "Silence or restore completion alerts for this turn. Failures and user decisions still need attention.",
    names: ["silence_current_turn", "notify_current_turn"],
    terms: "静默 免打扰 不通知 恢复提醒 当前轮 silence silent notify quiet turn"
  },
  {
    key: "tasks.organization", domain: "tasks", title: "Organize tasks",
    summary: "Archive, restore, pin, unpin or snooze up to 50 tasks on one computer. Check uncertain outcomes before retrying.",
    names: ["archive_sessions", "unarchive_sessions", "pin_sessions", "unpin_sessions", "snooze_sessions"],
    terms: "归档 取消归档 恢复归档 置顶 取消置顶 稍后处理 取回 提醒 任务 会话 pinning pinned"
  },
  {
    key: "tasks.delete", domain: "tasks", title: "Delete a task",
    summary: "Permanently delete one other task after an explicit owner confirmation. This cannot be undone.",
    names: ["delete_session"],
    terms: "删除任务 删除会话 永久删除 delete remove task"
  },
  {
    key: "tasks.history", domain: "tasks", title: "Search and read task history",
    summary: "Find past conversations by task, time, content or teammate and read the selected messages.",
    names: ["search_chat_history", "list_sessions", "get_chat_history"],
    terms: "老对话 历史 历史记录 会话 历史消息 聊天记录 对话记录 以前聊过 之前聊过 搜对话 查对话 old conversation"
  },
  {
    key: "tasks.branch", domain: "tasks", title: "Branch or rewind task history",
    summary: "Fork at a message, look up the receipt or request a confirmed rewind to before a user prompt.",
    names: ["fork_session", "rewind_session"], terms: "分叉 分支 从历史消息创建任务 交接聊天记录 消息回退 还原文件 回滚 对话撤回 fork branch handoff rewind rollback"
  },
  {
    key: "tasks.runtime", domain: "tasks", title: "Task runtime and model",
    summary: "Inspect the current task identity or inspect and change a task's Backend, model, provider and reasoning settings.",
    names: ["get_current_session_id", "get_session_runtime", "set_session_runtime"],
    terms: "任务 会话 模型 推理强度 供应商 运行设置 更换模型 fast effort"
  },
  {
    key: "tasks.shared-progress", domain: "groups-and-sharing", title: "Shared task progress",
    summary: "Read a shared task you have joined through its original link.",
    names: ["get_shared_task_progress"], terms: "共享任务 共享进度 同事共享 跟进进度 monitor"
  },
  {
    key: "devices.host-devices", domain: "devices", title: "Paired computers",
    summary: "Find authorized computer IDs and check their connection state.",
    names: ["list_machines"], terms: "设备 电脑 机器 连接 在线 离线 devices"
  },
  {
    key: "devices.remote-consent", domain: "devices", title: "Request remote control",
    summary: "Ask for approval at the target computer.",
    names: ["request_remote_control"], terms: "远控 远程控制 授权 允许"
  },
  {
    key: "devices.wol", domain: "devices", title: "Wake a computer",
    summary: "Request a Wake-on-LAN packet through an authorized computer.",
    names: ["wake_machine"], terms: "唤醒 开机 局域网 wol"
  }
];

const KEYWORDS: Readonly<Record<string, string>> = {
  send_to_session: "创建 新建 普通任务 任务发消息 发消息 跨任务 发送 另一个任务 另一个会话 create task message another task",
  list_dispatched_tasks: "派出 派出的任务 派出去的任务 新建的任务 派出任务一览 delegated tasks status tasks I created",
  get_task_digest: "进展 摘要 最新回复 待答问题",
  list_teammates: "伙伴 列出伙伴 查找伙伴",
  list_workdirs: "工作目录 项目目录 项目",
  list_history_devices: "历史设备 查找电脑",
  rename_sessions: "标题 改名 重命名",
  set_current_session_title: "当前任务标题 重命名",
  hibernate_task_worktree: "休眠 工作树 节省空间",
  read_session_attachment: "读取附件 文件",
  list_session_queue: "待发 排队 队列",
  update_session_queued_message: "修改队列 修改排队消息",
  cancel_session_queued_message: "取消队列 取消排队消息",
  move_session_queued_message: "移动队列 移动排队消息 调整待发顺序 置顶队列",
  hold_session_queued_message: "暂停单条消息 暂停排队消息 暂缓待发消息",
  steer_session_queued_message: "排队消息转插话 将待发消息插话",
  release_session_queue_hold: "恢复排队消息 恢复待发消息 解除单条暂停",
  control_session: "暂停任务 继续任务 恢复执行 暂停队列 恢复队列 重试任务 压缩上下文",
  steer_session: "插话 插嘴 引导",
  stop_session_turn: "停止 中止 打断",
  get_shared_task_state: "共享状态",
  create_shared_task_invitation: "邀请 共享 链接",
  request_phone_diagnostic_logs: "手机 诊断 日志",
  get_capabilities: "能力 目录 支持",
  terminal_start: "启动终端 运行命令 shell",
  terminal_stop: "停止终端 关闭终端",
  terminal_read: "查看输出",
  terminal_write: "输入命令"
};

const PHRASES: Readonly<Record<string, readonly string[]>> = {
  "native.send_to_session": [
    "创建任务", "新建任务", "创建普通任务", "新建普通任务", "向另一个任务发送消息", "给另一个任务发消息", "给已有任务发消息",
    "给伙伴发消息", "跨任务发送", "create task", "create a task", "message another task", "send a message to another task",
    "send a message to another session", "send to session"
  ],
  "tasks.inbox": [
    "我有哪些待处理问题", "待处理任务", "待处理列表", "看下收件箱", "收件箱里有什么", "哪些任务卡住了", "正在跑哪些任务",
    "task inbox", "pending tasks", "unread tasks", "needs attention", "list tasks"
  ],
  "native.list_dispatched_tasks": [
    "派出的任务", "派出去的任务", "我派出的任务", "新建的任务怎么样了", "派出去的任务怎么样了",
    "dispatched tasks", "tasks i created", "delegated tasks status"
  ]
};

function nativeDomain(tool: Tool): Domain {
  if (tool.name === "list_teammates") return "teammates";
  if (tool.name === "list_history_devices") return "devices";
  if (tool.name.includes("_shared_task_")) return "groups-and-sharing";
  if (tool.name.includes("import")) return "runtimes-and-storage";
  if (tool.name === "list_workdirs" || tool.category === "github") return "projects";
  if (tool.category === "terminal") return "tools-and-extensions";
  if (tool.category === "product" || tool.category === "settings" || tool.name === "request_phone_diagnostic_logs") return "application";
  return "tasks";
}

function catalogFor(tools: readonly Tool[]): readonly Control[] {
  const grouped = new Set([...GROUPS, ...INDEPENDENT_CONTROLS].filter(row => !row.provider).flatMap(group => group.names));
  const native = tools.filter(tool => !grouped.has(tool.name)).map(tool => ({
    key: `native.${tool.name}`, domain: nativeDomain(tool), title: tool.name,
    summary: tool.description.slice(0, 180), names: [tool.name],
    terms: [KEYWORDS[tool.name], tool.category === "terminal" ? "终端" : "",
      tool.name.includes("tag") ? "标签" : "", tool.name.includes("import") ? "导入" : ""].join(" ")
  }));
  return [...GROUPS, ...INDEPENDENT_CONTROLS, ...native];
}

const tokens = (s: string) => s.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? [];
const stem = (word: string) => word.length > 3 ? word.replace(/(?:ing|ed|(?<!s)s)$/u, "").replace(/e$/u, "") : word;

function rank(controls: readonly Control[], term: string): Control[] {
  const exact = controls.filter(row => row.key === term || row.names.includes(term));
  if (exact.length) return exact;
  const phrase = term.replace(/^(?:请(?:\s*帮我)?|please\b)[\s,，]*/u, "").replace(/[.!?。！？…\s]+$/u, "");
  const direct = controls.find(row => PHRASES[row.key]?.includes(phrase));
  if (direct) return [direct];

  // Match whole Chinese aliases inside sentences and weight less common words more heavily.
  const index = controls.map(row => ({
    row, names: new Set(tokens([row.key, row.title, row.terms, ...row.names].join(" ")).map(stem)),
    summary: new Set(tokens(row.summary).map(stem))
  }));
  const parts = new Set(tokens(term).map(stem).filter(token => token.length > 1 || /\p{Script=Han}/u.test(token)));
  for (const { names } of index) {
    for (const name of names) if (/\p{Script=Han}/u.test(name) && term.includes(name)) parts.add(name);
  }
  const scores = new Map<Control, number>();
  for (const part of parts) {
    const weights = index.map(({ names, summary }) => names.has(part) ? 5
      : /\p{Script=Han}/u.test(part) && [...names].some(name => name.includes(part)) ? 3 : summary.has(part) ? 1 : 0);
    const hits = weights.filter(Boolean).length;
    if (!hits) continue;
    const scale = Math.log1p(index.length / hits);
    index.forEach(({ row }, i) => {
      if (weights[i]) scores.set(row, (scores.get(row) ?? 0) + weights[i]! * scale);
    });
  }
  const threshold = Math.max(0, ...scores.values()) * 0.2;
  return [...scores].filter(([, score]) => score >= threshold)
    .sort(([a, x], [b, y]) => y - x || a.key.localeCompare(b.key)).map(([row]) => row);
}

type Query = Partial<Record<"key" | "operation" | "category" | "cursor" | "toolQuery", string | undefined>>;
interface Discovery {
  readonly server: string;
  readonly tools: readonly Tool[];
  readonly allowed: (tool: Tool) => boolean;
  readonly scope: readonly unknown[];
  readonly secret: Uint8Array;
  readonly taskOptions: () => object;
  readonly hasSettingsSection?: (section: string) => boolean;
  readonly runtime?: () => readonly RuntimeServer[];
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

function revision(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
}

export function readSessionControls(query: Query, discovery: Discovery): unknown {
  const { key, operation, category, cursor } = query;
  const term = query.toolQuery?.trim().toLowerCase();
  if (key && (term || cursor)) fail("INVALID_ARGS", "Choose a control key or a search page.");
  if (operation && !key) fail("INVALID_ARGS", "Choose a control key before requesting an operation.");
  if (category && !Object.hasOwn(DOMAINS, category)) fail("UNKNOWN_DOMAIN", "Read the control domains first.");
  const { server, tools, allowed } = discovery;
  const visible = new Map(tools.filter(allowed).map(tool => [tool.name, tool]));
  const controls = catalogFor(tools).filter(row => (!category || category === row.domain));
  const sections = new Set(visible.has("get_app_settings") ? controls.flatMap(row =>
    row.section && discovery.hasSettingsSection?.(row.section) !== false ? [row.section] : []) : []);
  // Match a built-in service and its tool together. An external MCP server
  // may have the same operation name without owning the product setting.
  const direct = new Map<string, Map<string, RuntimeTool>>();
  if ((key || term || category || cursor) && controls.some(row => row.provider && (!key || row.key === key))) {
    for (const entry of discovery.runtime?.() ?? []) {
      if (entry.source === "builtin" && entry.status === "registered" && controls.some(row => row.provider === entry.server)) {
        direct.set(entry.server, new Map(entry.tools.filter(tool => tool.inputSchema).map(tool => [tool.name, tool])));
      }
    }
  }
  const lookup = (row: Control, name: string): RuntimeTool | undefined =>
    row.provider ? direct.get(row.provider)?.get(name)
      : row.section && !sections.has(row.section) ? undefined : visible.get(name);
  const availability = (row: Control, names: readonly string[]) =>
    names.some(name => lookup(row, name)) ? "available" : !names.length ? "not_exposed"
      : row.provider && !discovery.runtime ? "runtime_discovery_unavailable" : "unavailable_in_context";
  const scope = "This task's tool access. Each call checks its original target, permissions and current state.";
  if (key) {
    const control = controls.find(row => row.key === key);
    if (!control) return fail("UNKNOWN_CONTROL", "Search for a control in the requested domain.");
    if (operation && !control.names.includes(operation)) fail("UNKNOWN_OPERATION", "Choose an operation listed under this control.");
    const names = operation ? [operation] : control.names;
    const operations = names.flatMap(name => {
      const tool = lookup(control, name);
      if (!tool) return [];
      const args = control.section ? { section: control.section }
        : name === "list_app_settings" && control.settingsQuery ? { query: control.settingsQuery } : undefined;
      return [{
        name, description: operation ? tool.description : tool.description.slice(0, 180),
        ...(name === "send_to_session" ? discovery.taskOptions() : {}),
        call: control.provider ? { server: control.provider, tool: name, args: {} }
          : { server, tool: "call_tool", args: { name, ...(args && { args }) } },
        ...(operation ? { inputSchema: tool.inputSchema, schemaComplete: true,
          ...(tool.readOnly !== undefined && { read_only: tool.readOnly }),
          ...(tool.requiresPermission !== undefined && { requiresPermission: tool.requiresPermission }) } : {
          describe: { server, tool: "call_tool", args: { name: "get_capabilities", args: { scope: "control", capabilityId: control.key, operation: name } } }
        })
      }];
    });
    return { control: {
      key, capabilityId: control.key, domain: control.domain, kind: control.section || control.settingsQuery ? "settings" : "operations",
      title: control.title, summary: control.summary, ...(control.location && { location: control.location }),
      ...(control.section && lookup(control, "get_app_settings") && { settingsSchema: {
        server, tool: "call_tool", args: { name: "get_app_settings", args: { section: control.section } }
      } }),
      availability: availability(control, names), scope, operations,
      missingOperations: names.filter(name => !lookup(control, name)), definitionRevision: revision([control, operations]),
      recovery: "Use the operation's own receipt. Check uncertain outcomes before another request."
    } };
  }
  if (!category && !term && !cursor) {
    return { domains: Object.entries(DOMAINS).filter(([id]) => controls.some(row => row.domain === id))
      .map(([id, title]) => ({ id, title })), next: "Pass scope=control and a category ID or toolQuery to get_capabilities." };
  }
  const matches = term ? rank(controls, term) : controls.sort((a, b) => a.key.localeCompare(b.key));
  const fingerprint = revision([discovery.scope, category, term, controls, [...visible.values()], [...sections],
    controls.filter(row => row.provider).map(row => row.names.map(name => lookup(row, name)))]);
  const token = (offset: number) => `${offset}.${createHmac("sha256", discovery.secret)
    .update(`controls.${fingerprint}.${offset}`).digest("base64url")}`;
  const start = cursor ? Number(cursor.split(".", 1)[0]) : 0;
  if (cursor && (!Number.isSafeInteger(start) || start <= 0 || start >= matches.length || start % 5 || token(start) !== cursor)) {
    fail("INVALID_CURSOR", "The task, control list or search changed. Start from the first page.");
  }
  const items = matches.slice(start, start + 5).map(row => ({
    key: row.key, capabilityId: row.key, title: row.title, summary: row.summary,
    ...(row.names.includes("send_to_session") && visible.has("send_to_session") ? discovery.taskOptions() : {}),
    availability: availability(row, row.names), ...(row.location && { location: row.location }),
    next: { server, tool: "list_tools", args: { capabilityId: row.key } }
  }));
  const end = start + items.length;
  return { items, total: matches.length, complete: end >= matches.length, nextCursor: end < matches.length ? token(end) : null, scope,
    ...(items.length ? {} : { hint: "Try a shorter query or inspect list_tools by category or exact name." }) };
}
