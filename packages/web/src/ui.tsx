import { Tag, Tooltip } from "antd";
import type { ExecutionStatus, ExecutionType, TaskStatus } from "@platform/shared";

const TASK_STATUS_META: Record<string, { color: string; label: string }> = {
  draft: { color: "default", label: "草稿" },
  queued: { color: "blue", label: "排队中" },
  planning: { color: "processing", label: "规划中" },
  running: { color: "processing", label: "执行中" },
  waiting_for_user: { color: "gold", label: "等待人工" },
  aggregating: { color: "purple", label: "聚合中" },
  awaiting_confirmation: { color: "gold", label: "待确认" },
  completed: { color: "success", label: "已完成" },
  failed: { color: "error", label: "失败" },
  cancelled: { color: "default", label: "已取消" },
};

const EXECUTION_STATUS_META: Record<string, { color: string; label: string }> = {
  pending: { color: "default", label: "等待调度" },
  scheduled: { color: "cyan", label: "已调度" },
  starting: { color: "processing", label: "启动中" },
  running: { color: "processing", label: "运行中" },
  waiting_for_user: { color: "gold", label: "等待人工" },
  completed: { color: "success", label: "已完成" },
  failed: { color: "error", label: "失败" },
  cancelled: { color: "default", label: "已取消" },
  retrying: { color: "orange", label: "重试中" },
};

const EXECUTION_TYPE_LABEL: Record<string, string> = {
  log: "日志分析",
  image: "图像分析",
  code: "代码分析",
  validation: "验证",
  summary: "摘要聚合",
};

const AGENT_LABEL: Record<string, string> = {
  opencode: "opencode",
  claude: "claude",
  shell: "shell",
};

export function TaskStatusTag({ status }: { status: TaskStatus | string }) {
  const meta = TASK_STATUS_META[status] ?? { color: "default", label: status };
  return <Tag color={meta.color}>{meta.label}</Tag>;
}

export function ExecutionStatusTag({ status }: { status: ExecutionStatus | string }) {
  const meta = EXECUTION_STATUS_META[status] ?? { color: "default", label: status };
  return <Tag color={meta.color}>{meta.label}</Tag>;
}

export function executionTypeLabel(type: ExecutionType | string): string {
  return EXECUTION_TYPE_LABEL[type] ?? type;
}

export function agentLabel(type: string): string {
  return AGENT_LABEL[type] ?? type;
}

export function AgentStatusTag({ status }: { status: string }) {
  const map: Record<string, { color: string; label: string; tip?: string }> = {
    working: { color: "processing", label: "working" },
    idle: { color: "cyan", label: "idle" },
    done: { color: "success", label: "done" },
    blocked: { color: "gold", label: "blocked" },
    error: { color: "error", label: "error" },
    unknown: { color: "default", label: "unknown", tip: "未收到 OSC 7501 或可靠结构化状态，按规范显示为 unknown" },
  };
  const meta = map[status] ?? { color: "default", label: status };
  const tag = <Tag color={meta.color}>{meta.label}</Tag>;
  return meta.tip ? <Tooltip title={meta.tip}>{tag}</Tooltip> : tag;
}

export function MachineStatusTag({ status }: { status: string }) {
  const map: Record<string, { color: string; label: string }> = {
    online: { color: "success", label: "在线" },
    offline: { color: "error", label: "离线" },
    maintenance: { color: "warning", label: "维护中" },
  };
  const meta = map[status] ?? { color: "default", label: status };
  return <Tag color={meta.color}>{meta.label}</Tag>;
}

export function EventTypeLabel({ type }: { type: string }) {
  const labels: Record<string, string> = {
    "task.created": "任务创建",
    "task.updated": "任务更新",
    "task.planning": "任务规划",
    "task.started": "任务启动",
    "task.completed": "任务完成",
    "task.failed": "任务失败",
    "task.cancelled": "任务取消",
    "task.aggregating": "开始聚合",
    "task.fallback": "回退确定性聚合",
    "task.supplement_added": "补充信息",
    "task.rerun_requested": "请求重新运行",
    "task.rerun_started": "重新运行开始",
    "task.awaiting_confirmation": "等待确认",
    "task.confirmed": "确认完成",
    "task.resources_cleaned": "资源已清理",
    "task.cleanup_failed": "资源清理失败",
    "task.telemetry": "打点快照",
    "report.generated": "报告生成",
    "summary.queued": "摘要执行入队",
    "execution.created": "执行创建",
    "execution.scheduled": "执行调度",
    "execution.waiting_for_capacity": "等待机器容量",
    "execution.started": "执行启动",
    "execution.terminal_created": "终端创建",
    "execution.prompt_sent": "提示词已发送",
    "execution.polling": "轮询结果",
    "execution.result_invalid": "结果校验失败",
    "execution.completed": "执行完成",
    "execution.failed": "执行失败",
    "execution.cancelled": "执行取消",
    "execution.retry_scheduled": "安排重试",
    "execution.retried": "手动重试",
    "execution.message_sent": "发送消息",
    "execution.terminal_cleaned": "终端清理",
    "execution.output_saved": "输出归档",
  };
  return <span>{labels[type] ?? type}</span>;
}

const CLEANUP_STATUS_META: Record<string, { color: string; label: string }> = {
  not_started: { color: "default", label: "未清理" },
  completed: { color: "success", label: "已清理" },
  failed: { color: "error", label: "清理失败" },
};

export function CleanupStatusTag({ status }: { status: string }) {
  const meta = CLEANUP_STATUS_META[status] ?? { color: "default", label: status };
  return <Tag color={meta.color}>{meta.label}</Tag>;
}
