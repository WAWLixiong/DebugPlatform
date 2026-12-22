import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Descriptions,
  Empty,
  Input,
  Modal,
  Select,
  Space,
  Spin,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  Upload,
} from "antd";
import type { UploadFile } from "antd";
import {
  ArrowLeftOutlined,
  CaretRightOutlined,
  CheckCircleOutlined,
  ClearOutlined,
  DeleteOutlined,
  EditOutlined,
  InboxOutlined,
  MessageOutlined,
  PlusOutlined,
  ReloadOutlined,
  StopOutlined,
  SyncOutlined,
  DesktopOutlined,
  FileTextOutlined,
} from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import { getTaskRepositories } from "@platform/shared";
import type {
  AttachmentView,
  EvidenceItem,
  ExecutionEventView,
  ExecutionResult,
  ExecutionView,
  Finding,
  ReportView,
  TaskCleanupView,
  TaskCleanupWorkspaceView,
  TaskRoundStat,
  TaskTelemetryView,
  TaskView,
} from "@platform/shared";
import {
  attachmentApi,
  errorText,
  executionApi,
  formatBytes,
  formatTs,
  taskApi,
  type TaskDetail,
  type TaskEventItem,
} from "./api";
import { navigate } from "./nav";
import { TerminalView } from "./TerminalView";
import {
  AgentStatusTag,
  CleanupStatusTag,
  EventTypeLabel,
  ExecutionStatusTag,
  TaskStatusTag,
  agentLabel,
  executionTypeLabel,
} from "./ui";
import type { TaskDetailPageProps } from "./App";

const ACTIVE_EXECUTION_STATUSES = ["pending", "scheduled", "starting", "running", "waiting_for_user", "retrying"];
const TERMINAL_TASK_STATUSES = ["completed", "failed", "cancelled"];
const POLL_STOP_STATUSES = [...TERMINAL_TASK_STATUSES, "awaiting_confirmation"];
const SSE_EVENTS = [
  "task.updated",
  "task.event",
  "execution.updated",
  "execution.event",
  "report.generated",
  "session.updated",
  "heartbeat",
];

function isActiveExecution(status: string): boolean {
  return ACTIVE_EXECUTION_STATUSES.includes(status);
}

function formatSeconds(value: number | null | undefined): string {
  if (value === null || value === undefined) return "-";
  if (value < 60) return `${value} 秒`;
  const minutes = Math.floor(value / 60);
  const seconds = Math.round((value - minutes * 60) * 10) / 10;
  return `${minutes} 分 ${seconds} 秒`;
}

function fallbackTelemetry(task: TaskView): TaskTelemetryView {
  return {
    computedAt: Date.now(),
    currentRound: task.currentRound ?? 1,
    totalRounds: task.currentRound ?? 1,
    supplementCount: task.supplementCount ?? 0,
    rerunCount: task.rerunCount ?? 0,
    firstReportAt: task.firstReportAt ?? null,
    confirmedAt: task.confirmedAt ?? null,
    totalSeconds: null,
    elapsedSeconds: null,
    timeToFirstReportSeconds: null,
    timeToConfirmSeconds: null,
    currentRoundSeconds: null,
    cleanupStatus: task.cleanup?.status ?? "not_started",
    cleanupAttempts: task.cleanup?.attempts ?? 0,
    cleanupErrors: task.cleanup?.errors ?? [],
    reportCount: 0,
    eventCounts: {},
    roundStats: [],
    marks: [],
  };
}

function TelemetryPanel({
  telemetry,
  cleanup,
}: {
  telemetry: TaskTelemetryView;
  cleanup: TaskCleanupView;
}) {
  const roundColumns: ColumnsType<TaskRoundStat> = [
    {
      title: "轮次",
      dataIndex: "round",
      key: "round",
      width: 70,
      render: (value: number) => <Tag color="blue">第 {value} 轮</Tag>,
    },
    {
      title: "状态",
      dataIndex: "status",
      key: "status",
      width: 110,
      render: (value: string) =>
        value === "superseded" ? <Tag>已被重跑替代</Tag> : <TaskStatusTag status={value} />,
    },
    {
      title: "开始时间",
      dataIndex: "startedAt",
      key: "startedAt",
      width: 165,
      render: (value: number | null) => formatTs(value),
    },
    {
      title: "报告时间",
      dataIndex: "reportAt",
      key: "reportAt",
      width: 165,
      render: (value: number | null) => formatTs(value),
    },
    {
      title: "完成时间",
      dataIndex: "completedAt",
      key: "completedAt",
      width: 165,
      render: (value: number | null) => formatTs(value),
    },
    {
      title: "耗时",
      dataIndex: "durationSeconds",
      key: "durationSeconds",
      width: 110,
      render: (value: number | null) => formatSeconds(value),
    },
    {
      title: "执行（完成/失败/尝试）",
      key: "executions",
      width: 170,
      render: (_value, record) => `${record.executionCount}（${record.completedExecutions}/${record.failedExecutions}/${record.totalAttempts}）`,
    },
    {
      title: "补充",
      dataIndex: "supplementCount",
      key: "supplementCount",
      width: 70,
    },
    {
      title: "触发重跑",
      dataIndex: "rerunTriggered",
      key: "rerunTriggered",
      width: 90,
      render: (value: boolean) => (value ? <Tag color="orange">是</Tag> : <Tag>否</Tag>),
    },
    {
      title: "生成方式",
      dataIndex: "generatedBy",
      key: "generatedBy",
      width: 130,
      render: (value: string | null) =>
        value === "deterministic" ? "确定性聚合" : value === "summary-agent" ? "摘要 Agent" : (value ?? "-"),
    },
    {
      title: "报告 ID",
      dataIndex: "reportId",
      key: "reportId",
      width: 150,
      render: (value: string | null) => (value ? <span className="mono">{value.slice(0, 12)}…</span> : "-"),
    },
  ];

  const markColumns: ColumnsType<TaskTelemetryView["marks"][number]> = [
    {
      title: "时间",
      dataIndex: "at",
      key: "at",
      width: 165,
      render: (value: number) => formatTs(value),
    },
    {
      title: "类型",
      dataIndex: "type",
      key: "type",
      width: 180,
      render: (value: string) => (
        <span>
          <EventTypeLabel type={value} /> <span className="muted mono">{value}</span>
        </span>
      ),
    },
    {
      title: "轮次",
      dataIndex: "round",
      key: "round",
      width: 70,
      render: (value: number) => `第 ${value} 轮`,
    },
    {
      title: "来源",
      dataIndex: "source",
      key: "source",
      width: 80,
      render: (value: string) => <Tag color={value === "task" ? "blue" : "purple"}>{value === "task" ? "任务" : "执行"}</Tag>,
    },
    {
      title: "Execution",
      dataIndex: "executionId",
      key: "executionId",
      width: 140,
      render: (value: string | null) => (value ? <span className="mono">{value.slice(0, 12)}…</span> : "-"),
    },
    {
      title: "详情",
      dataIndex: "payload",
      key: "payload",
      render: (value: Record<string, unknown> | null) => (
        <span className="mono" style={{ wordBreak: "break-word" }}>
          {value ? JSON.stringify(value) : "-"}
        </span>
      ),
    },
  ];

  const workspaceColumns: ColumnsType<TaskCleanupWorkspaceView> = [
    {
      title: "机器",
      key: "machine",
      width: 160,
      render: (_value, record) => `${record.machineName}${record.hcName ? ` (${record.hcName})` : ""}`,
    },
    {
      title: "工作目录",
      dataIndex: "path",
      key: "path",
      render: (value: string) => <span className="mono">{value || "-"}</span>,
    },
    {
      title: "状态",
      dataIndex: "status",
      key: "status",
      width: 100,
      render: (value: string) => {
        const map: Record<string, { color: string; label: string }> = {
          removed: { color: "success", label: "已删除" },
          skipped: { color: "default", label: "不存在" },
          failed: { color: "error", label: "失败" },
        };
        const meta = map[value] ?? { color: "default", label: value };
        return <Tag color={meta.color}>{meta.label}</Tag>;
      },
    },
    {
      title: "错误",
      dataIndex: "error",
      key: "error",
      render: (value: string | null | undefined) =>
        value ? <Typography.Text type="danger">{value}</Typography.Text> : <span className="muted">-</span>,
    },
  ];

  const eventCounts = Object.entries(telemetry.eventCounts ?? {}).sort((a, b) => b[1] - a[1]);
  const cleanupErrors = cleanup.errors ?? telemetry.cleanupErrors ?? [];

  return (
    <div>
      <div className="report-section">
        <h4>打点概况</h4>
        <Descriptions size="small" bordered column={{ xs: 1, sm: 2, lg: 3 }}>
          <Descriptions.Item label="当前轮次">第 {telemetry.currentRound} 轮 / 共 {telemetry.totalRounds} 轮</Descriptions.Item>
          <Descriptions.Item label="补充次数">{telemetry.supplementCount}</Descriptions.Item>
          <Descriptions.Item label="重跑次数">{telemetry.rerunCount}</Descriptions.Item>
          <Descriptions.Item label="首次报告耗时">{formatSeconds(telemetry.timeToFirstReportSeconds)}</Descriptions.Item>
          <Descriptions.Item label="确认耗时">{formatSeconds(telemetry.timeToConfirmSeconds)}</Descriptions.Item>
          <Descriptions.Item label="总耗时">
            {telemetry.totalSeconds !== null ? formatSeconds(telemetry.totalSeconds) : `进行中（${formatSeconds(telemetry.elapsedSeconds)}）`}
          </Descriptions.Item>
          <Descriptions.Item label="当前轮耗时">{formatSeconds(telemetry.currentRoundSeconds)}</Descriptions.Item>
          <Descriptions.Item label="报告数">{telemetry.reportCount}</Descriptions.Item>
          <Descriptions.Item label="清理状态">
            <Space size={6}>
              <CleanupStatusTag status={cleanup.status} />
              <span className="muted">尝试 {cleanup.attempts} 次</span>
            </Space>
          </Descriptions.Item>
          <Descriptions.Item label="释放租约 / 关闭会话">
            {cleanup.releasedLeases} / {cleanup.sessionsClosed}
          </Descriptions.Item>
          <Descriptions.Item label="终端发现 / 移除">
            {cleanup.terminalsFound} / {cleanup.terminalsRemoved}
          </Descriptions.Item>
          <Descriptions.Item label="清理时间">{formatTs(cleanup.cleanedAt)}</Descriptions.Item>
          <Descriptions.Item label="首次报告时间">{formatTs(telemetry.firstReportAt)}</Descriptions.Item>
          <Descriptions.Item label="确认时间">{formatTs(telemetry.confirmedAt)}</Descriptions.Item>
          <Descriptions.Item label="打点计算时间">{formatTs(telemetry.computedAt)}</Descriptions.Item>
          {cleanupErrors.length > 0 ? (
            <Descriptions.Item label="清理错误" span={3}>
              <Typography.Text type="danger">{cleanupErrors.join("；")}</Typography.Text>
            </Descriptions.Item>
          ) : null}
        </Descriptions>
      </div>

      <div className="report-section">
        <h4>轮次统计（{telemetry.roundStats.length}）</h4>
        <Table<TaskRoundStat>
          rowKey="round"
          size="small"
          pagination={false}
          columns={roundColumns}
          dataSource={telemetry.roundStats}
          scroll={{ x: 1400 }}
          locale={{ emptyText: "暂无轮次数据" }}
        />
      </div>

      <div className="report-section">
        <h4>事件计数</h4>
        {eventCounts.length === 0 ? (
          <span className="muted">暂无事件</span>
        ) : (
          <Space wrap size={8}>
            {eventCounts.map(([type, count]) => (
              <Tag key={type}>
                <EventTypeLabel type={type} /> <span className="mono">{type}</span> × {count}
              </Tag>
            ))}
          </Space>
        )}
      </div>

      <div className="report-section">
        <h4>清理工作目录（{cleanup.workspaces.length}）</h4>
        <Table<TaskCleanupWorkspaceView>
          rowKey={(record) => `${record.machineId}-${record.path}`}
          size="small"
          pagination={false}
          columns={workspaceColumns}
          dataSource={cleanup.workspaces}
          locale={{ emptyText: "尚未清理或未涉及远端工作目录" }}
        />
      </div>

      <div className="report-section">
        <h4>打点事件（{telemetry.marks.length}）</h4>
        <Table<TaskTelemetryView["marks"][number]>
          rowKey={(record, index) => `${record.at}-${record.type}-${index}`}
          size="small"
          pagination={{ pageSize: 30, showSizeChanger: false, hideOnSinglePage: true }}
          columns={markColumns}
          dataSource={telemetry.marks}
          scroll={{ x: 1000 }}
          locale={{ emptyText: "暂无打点事件" }}
        />
      </div>
    </div>
  );
}

function EvidenceList({ items }: { items: EvidenceItem[] }) {
  if (items.length === 0) return <span className="muted">无</span>;
  return (
    <div>
      {items.map((item, index) => (
        <div className="evidence-item" key={`${item.source}-${index}`}>
          <div>
            <Tag color="blue">{item.source}</Tag>
            {item.location ? <span className="mono">{item.location}</span> : null}
          </div>
          {item.excerpt ? <div style={{ marginTop: 3, whiteSpace: "pre-wrap" }}>{item.excerpt}</div> : null}
          {item.executionId ? (
            <div className="muted mono" style={{ marginTop: 2 }}>
              execution: {item.executionId}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function StringList({ items, empty = "无" }: { items: string[] | undefined; empty?: string }) {
  const list = items ?? [];
  if (list.length === 0) return <span className="muted">{empty}</span>;
  return (
    <ul style={{ margin: 0, paddingLeft: 20 }}>
      {list.map((item, index) => (
        <li key={index} style={{ marginBottom: 4, whiteSpace: "pre-wrap" }}>
          {item}
        </li>
      ))}
    </ul>
  );
}

function FindingCard({ finding }: { finding: Finding }) {
  const kind = finding.kind ?? "fact";
  const kindTag =
    kind === "fact" ? (
      <Tag color="green">事实 fact</Tag>
    ) : kind === "inference" ? (
      <Tag color="gold">推断 inference</Tag>
    ) : (
      <Tag color="default">未验证 unverified</Tag>
    );
  return (
    <div className="result-block" style={{ marginBottom: 10 }}>
      <Space wrap size={8} style={{ marginBottom: 6 }}>
        <strong>{finding.title}</strong>
        {kindTag}
        <Tag>置信度 {(finding.confidence * 100).toFixed(0)}%</Tag>
      </Space>
      {finding.description ? <div style={{ marginBottom: 8, whiteSpace: "pre-wrap" }}>{finding.description}</div> : null}
      <EvidenceList items={finding.evidence ?? []} />
    </div>
  );
}

function ReportPanel({ report }: { report: ReportView }) {
  const reportRepositories = getTaskRepositories(report);
  return (
    <div>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message={
          <span>
            报告生成方式：
            <Tag color={report.generatedBy === "deterministic" ? "default" : "purple"} style={{ marginLeft: 6 }}>
              {report.generatedBy === "deterministic" ? "确定性聚合 deterministic" : "摘要 Agent summary-agent"}
            </Tag>
            <span className="muted" style={{ marginLeft: 8 }}>
              更新于 {formatTs(report.updatedAt)} · 严格区分事实 / 推断 / 未知
            </span>
          </span>
        }
      />
      <div className="report-section">
        <h4>摘要</h4>
        <div className="result-block" style={{ whiteSpace: "pre-wrap" }}>
          {report.summary || "（无摘要）"}
        </div>
      </div>
      {reportRepositories.length > 0 ? (
        <div className="report-section">
          <h4>关联代码仓库（{reportRepositories.length}）</h4>
          <Space direction="vertical" style={{ width: "100%" }} size={8}>
            {reportRepositories.map((repo, index) => (
              <div className="result-block" key={`${repo.url}-${index}`}>
                <Space wrap size={8}>
                  <Tag color="blue">#{index + 1}</Tag>
                  <span className="mono">{repo.url}</span>
                </Space>
                <div className="muted" style={{ marginTop: 4 }}>
                  分支：<span className="mono">{repo.branch || "-"}</span> · Commit：
                  <span className="mono">{repo.commit || "未解析"}</span>
                </div>
              </div>
            ))}
          </Space>
        </div>
      ) : null}
      <div className="report-section">
        <h4>核心结论（{report.findings.length}）</h4>
        {report.findings.length === 0 ? (
          <span className="muted">暂无结论</span>
        ) : (
          report.findings.map((finding, index) => <FindingCard key={index} finding={finding} />)
        )}
      </div>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))",
          gap: 16,
          marginBottom: 18,
        }}
      >
        <div className="result-block">
          <h4 style={{ marginTop: 0 }}>事实 Facts</h4>
          <StringList items={report.facts} />
        </div>
        <div className="result-block">
          <h4 style={{ marginTop: 0 }}>推断 Inferences</h4>
          <StringList items={report.inferences} />
        </div>
        <div className="result-block">
          <h4 style={{ marginTop: 0 }}>未知 Unknowns</h4>
          <StringList items={report.unknowns} />
        </div>
        <div className="result-block">
          <h4 style={{ marginTop: 0 }}>后续步骤 Next Steps</h4>
          <StringList items={report.nextSteps} />
        </div>
      </div>
      <div className="report-section">
        <h4>证据来源（{report.evidence.length}）</h4>
        <EvidenceList items={report.evidence} />
      </div>
      <div className="report-section">
        <h4>各执行结果（{report.executionResults.length}）</h4>
        {report.executionResults.length === 0 ? (
          <span className="muted">暂无执行结果</span>
        ) : (
          report.executionResults.map((item) => (
            <div key={item.executionId} className="result-block" style={{ marginBottom: 10 }}>
              <Space wrap size={8} style={{ marginBottom: 6 }}>
                <Tag color="blue">{executionTypeLabel(item.executionType)}</Tag>
                <Tag>{item.status}</Tag>
                {item.machine ? <span className="muted">机器：{item.machine}</span> : null}
                <span className="muted mono">{item.executionId}</span>
              </Space>
              {item.error ? <Alert type="warning" showIcon message={item.error} style={{ marginBottom: 6 }} /> : null}
              {item.result ? (
                <>
                  <div style={{ marginBottom: 6, whiteSpace: "pre-wrap" }}>{item.result.summary}</div>
                  {item.result.findings?.length ? (
                    <div style={{ marginBottom: 6 }}>
                      <strong>发现：</strong>
                      {item.result.findings.map((finding, index) => (
                        <FindingCard key={index} finding={finding} />
                      ))}
                    </div>
                  ) : null}
                  {item.result.unknowns?.length ? (
                    <div style={{ marginBottom: 4 }}>
                      <strong>未知：</strong>
                      <StringList items={item.result.unknowns} />
                    </div>
                  ) : null}
                  {item.result.evidence?.length ? (
                    <div>
                      <strong>证据：</strong>
                      <EvidenceList items={item.result.evidence} />
                    </div>
                  ) : null}
                </>
              ) : (
                <span className="muted">无有效结果</span>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function ExecutionResultView({ result }: { result: ExecutionResult | null }) {
  if (!result) return <span className="muted">暂无结果</span>;
  return (
    <div className="result-block">
      <div style={{ marginBottom: 6, whiteSpace: "pre-wrap" }}>{result.summary}</div>
      {result.findings?.length ? (
        <div style={{ marginBottom: 6 }}>
          <strong>发现：</strong>
          {result.findings.map((finding, index) => (
            <FindingCard key={index} finding={finding} />
          ))}
        </div>
      ) : null}
      {result.facts?.length ? (
        <div style={{ marginBottom: 4 }}>
          <strong>事实：</strong>
          <StringList items={result.facts} />
        </div>
      ) : null}
      {result.inferences?.length ? (
        <div style={{ marginBottom: 4 }}>
          <strong>推断：</strong>
          <StringList items={result.inferences} />
        </div>
      ) : null}
      {result.unknowns?.length ? (
        <div style={{ marginBottom: 4 }}>
          <strong>未知：</strong>
          <StringList items={result.unknowns} />
        </div>
      ) : null}
      {result.next_steps?.length ? (
        <div style={{ marginBottom: 4 }}>
          <strong>后续步骤：</strong>
          <StringList items={result.next_steps} />
        </div>
      ) : null}
      {result.evidence?.length ? (
        <div>
          <strong>证据：</strong>
          <EvidenceList items={result.evidence} />
        </div>
      ) : null}
    </div>
  );
}

function ExecutionExpanded({
  execution,
  onMessage,
}: {
  execution: ExecutionView;
  onMessage: (executionId: string, text: string) => Promise<void>;
}) {
  const [events, setEvents] = useState<ExecutionEventView[] | null>(null);
  const [output, setOutput] = useState<{ text: string; live: boolean; source: string } | null>(null);
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [loadingOutput, setLoadingOutput] = useState(false);
  const [outputError, setOutputError] = useState<string | null>(null);
  const [messageText, setMessageText] = useState("");
  const [sending, setSending] = useState(false);

  const loadEvents = useCallback(async () => {
    setLoadingEvents(true);
    try {
      const data = await executionApi.get(execution.id);
      setEvents(data.events);
    } catch {
      setEvents([]);
    } finally {
      setLoadingEvents(false);
    }
  }, [execution.id]);

  useEffect(() => {
    void loadEvents();
  }, [loadEvents, execution.status, execution.attempt]);

  const loadOutput = async () => {
    setLoadingOutput(true);
    setOutputError(null);
    try {
      const data = await executionApi.output(execution.id);
      setOutput(data.output);
    } catch (err) {
      setOutputError(errorText(err));
    } finally {
      setLoadingOutput(false);
    }
  };

  const send = async () => {
    const text = messageText.trim();
    if (!text) return;
    setSending(true);
    try {
      await onMessage(execution.id, text);
      setMessageText("");
    } finally {
      setSending(false);
    }
  };

  return (
    <div style={{ padding: "4px 8px 8px" }}>
      <Descriptions size="small" column={2} bordered style={{ marginBottom: 12 }}>
        <Descriptions.Item label="Execution ID" span={2}>
          <span className="mono">{execution.id}</span>
        </Descriptions.Item>
        <Descriptions.Item label="轮次">
          <Tag color="blue">第 {execution.round ?? 1} 轮</Tag>
        </Descriptions.Item>
        <Descriptions.Item label="尝试次数">
          {execution.attempt} / {execution.maxAttempts}
        </Descriptions.Item>
        <Descriptions.Item label="调度说明" span={2}>
          {execution.schedulerReason || <span className="muted">-</span>}
        </Descriptions.Item>
        <Descriptions.Item label="工作目录" span={2}>
          <span className="mono">{execution.workspace || "-"}</span>
        </Descriptions.Item>
        <Descriptions.Item label="终端地址" span={2}>
          <span className="mono">{execution.terminalAddress || "-"}</span>
        </Descriptions.Item>
        <Descriptions.Item label="错误" span={2}>
          {execution.error ? <Typography.Text type="danger">{execution.error}</Typography.Text> : <span className="muted">-</span>}
        </Descriptions.Item>
        <Descriptions.Item label="结果校验">
          {execution.resultValid === null ? (
            <span className="muted">未校验</span>
          ) : execution.resultValid ? (
            <Tag color="success">通过</Tag>
          ) : (
            <Tag color="error">未通过</Tag>
          )}
        </Descriptions.Item>
        <Descriptions.Item label="Agent 状态">
          {execution.session ? <AgentStatusTag status={execution.session.agentStatus} /> : <span className="muted">-</span>}
        </Descriptions.Item>
      </Descriptions>

      {execution.prompt ? (
        <div style={{ marginBottom: 12 }}>
          <div style={{ fontWeight: 600, marginBottom: 6, fontSize: 13 }}>发送给 Agent 的 Prompt</div>
          <pre className="output-pre" style={{ maxHeight: 220 }}>
            {execution.prompt}
          </pre>
        </div>
      ) : null}

      {execution.result ? (
        <div style={{ marginBottom: 12 }}>
          <div style={{ fontWeight: 600, marginBottom: 6, fontSize: 13 }}>结构化结果</div>
          <ExecutionResultView result={execution.result} />
        </div>
      ) : null}

      {execution.status === "running" || execution.status === "waiting_for_user" ? (
        <div style={{ marginBottom: 12 }}>
          <div style={{ fontWeight: 600, marginBottom: 6, fontSize: 13 }}>向终端发送人工消息</div>
          <Space.Compact style={{ width: "100%" }}>
            <Input
              value={messageText}
              onChange={(event) => setMessageText(event.target.value)}
              placeholder="补充信息或指示 Agent 调整方向（将写入审计日志）"
              onPressEnter={() => void send()}
              maxLength={8000}
            />
            <Button type="primary" icon={<MessageOutlined />} loading={sending} onClick={() => void send()}>
              发送
            </Button>
          </Space.Compact>
        </div>
      ) : null}

      <div style={{ marginBottom: 12 }}>
        <Space style={{ marginBottom: 6 }}>
          <span style={{ fontWeight: 600, fontSize: 13 }}>终端输出归档</span>
          <Button size="small" loading={loadingOutput} onClick={() => void loadOutput()}>
            读取输出
          </Button>
        </Space>
        {outputError ? <Alert type="error" showIcon message={outputError} style={{ marginBottom: 6 }} /> : null}
        {output ? (
          <>
            <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
              来源：{output.source} · {output.live ? "实时终端" : "归档快照"}
            </div>
            <pre className="output-pre">{output.text || "（输出为空）"}</pre>
          </>
        ) : null}
      </div>

      <div>
        <div style={{ fontWeight: 600, marginBottom: 6, fontSize: 13 }}>执行事件（{events?.length ?? 0}）</div>
        {loadingEvents && !events ? (
          <Spin size="small" />
        ) : events && events.length > 0 ? (
          <div className="event-list" style={{ maxHeight: 260 }}>
            {events.map((event) => (
              <div className="event-row" key={event.id}>
                <span className="muted">{formatTs(event.createdAt)}</span>
                <span>
                  <EventTypeLabel type={event.eventType} />
                </span>
                <span className="mono" style={{ wordBreak: "break-word" }}>
                  {event.payload ? JSON.stringify(event.payload) : ""}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <span className="muted">暂无事件</span>
        )}
      </div>
    </div>
  );
}

export function TaskDetailPage({ me, taskId }: TaskDetailPageProps) {
  const { message, modal } = AntApp.useApp();
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [agentType, setAgentType] = useState<string>(me.config.defaultAgent || "opencode");
  const [terminalExec, setTerminalExec] = useState<ExecutionView | null>(null);
  const [activeTab, setActiveTab] = useState("overview");
  const [reportRound, setReportRound] = useState<number | null>(null);
  const [rerunOpen, setRerunOpen] = useState(false);
  const [rerunText, setRerunText] = useState("");
  const [rerunAgent, setRerunAgent] = useState<string | undefined>(undefined);
  const [rerunAttachments, setRerunAttachments] = useState<AttachmentView[]>([]);
  const [rerunFileList, setRerunFileList] = useState<UploadFile[]>([]);
  const [rerunUploading, setRerunUploading] = useState(false);
  const [rerunSubmitting, setRerunSubmitting] = useState(false);
  const rerunSessionRef = useRef(0);
  const detailRef = useRef<TaskDetail | null>(null);
  detailRef.current = detail;
  const refreshTimerRef = useRef<number | null>(null);

  const agentOptions = useMemo(() => {
    const entries = Object.entries(me.config.agents);
    if (entries.length === 0) return [{ value: "opencode", label: "opencode" }];
    return entries.map(([key, value]) => ({ value: key, label: value.displayName || key }));
  }, [me.config.agents]);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const data = await taskApi.get(taskId);
        setDetail(data);
        setError(null);
      } catch (err) {
        const text = errorText(err);
        setError(text);
        if (!silent) message.error(text);
      } finally {
        setLoading(false);
      }
    },
    [message, taskId],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // SSE live updates (with polling fallback below).
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const source = new EventSource(`/api/tasks/${encodeURIComponent(taskId)}/stream`);
    const scheduleRefresh = () => {
      if (refreshTimerRef.current !== null) return;
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null;
        void load(true);
      }, 250);
    };
    source.addEventListener("snapshot", (event) => {
      try {
        const snapshot = JSON.parse((event as MessageEvent).data) as Record<string, unknown>;
        if (snapshot.task && Array.isArray(snapshot.executions)) {
          const nextTask = snapshot.task as TaskDetail["task"];
          const nextReport = (snapshot.report ?? null) as TaskDetail["report"];
          const nextReportHistory = Array.isArray(snapshot.reportHistory)
            ? (snapshot.reportHistory as ReportView[])
            : nextReport
              ? [nextReport]
              : [];
          setDetail({
            task: nextTask,
            executions: snapshot.executions as TaskDetail["executions"],
            report: nextReport,
            reportHistory: nextReportHistory,
            events: (snapshot.events ?? []) as TaskDetail["events"],
            telemetry:
              (snapshot.telemetry as TaskTelemetryView | undefined) ??
              detailRef.current?.telemetry ??
              fallbackTelemetry(nextTask),
          });
          setLoading(false);
        }
      } catch {
        // ignore malformed snapshot
      }
    });
    for (const name of SSE_EVENTS) {
      if (name === "heartbeat") continue;
      source.addEventListener(name, scheduleRefresh);
    }
    source.onerror = () => {
      // Browser reconnects automatically; polling fallback keeps the page fresh.
    };
    return () => {
      source.close();
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [load, taskId]);

  // Polling fallback: every 2.5s while task is still in progress.
  const taskStatus = detail?.task.status ?? null;
  useEffect(() => {
    if (!taskStatus || POLL_STOP_STATUSES.includes(taskStatus)) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void load(true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [load, taskStatus]);

  const runAction = async (key: string, fn: () => Promise<TaskDetail | void>, successText: string) => {
    setBusy(key);
    try {
      const result = await fn();
      if (result) setDetail(result);
      else await load(true);
      message.success(successText);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const startTask = () =>
    runAction(
      "start",
      () => taskApi.start(taskId, agentType),
      detail?.task.status === "cancelled" ? "任务已重新启动" : "任务已启动",
    );

  const rerunWithoutSupplement = () => {
    modal.confirm({
      title: "无需补充信息，直接重新运行？",
      content:
        "将不添加新的补充说明或附件，基于当前任务内容、附件与上一轮使用的 Agent 创建新一轮分析；历史执行与报告会保留。适用于环境问题导致的执行失败。",
      okText: "重新运行",
      cancelText: "返回",
      onOk: async () => {
        setBusy("rerun-direct");
        try {
          const result = await taskApi.rerun(taskId, {});
          setDetail(result);
          setReportRound(null);
          message.success(`已开始第 ${result.task.currentRound} 轮分析`);
        } catch (err) {
          message.error(errorText(err));
        } finally {
          setBusy(null);
        }
      },
    });
  };

  const cancelTask = () => {
    modal.confirm({
      title: "取消任务？",
      content: "将取消所有等待与运行中的执行，并关闭对应终端；已产生的结果会保留在历史中。",
      okText: "确认取消",
      okButtonProps: { danger: true },
      cancelText: "返回",
      onOk: () => runAction("cancel", () => taskApi.cancel(taskId), "任务已取消"),
    });
  };

  const retryExecution = (execution: ExecutionView) => {
    modal.confirm({
      title: `重试执行「${executionTypeLabel(execution.executionType)}」？`,
      content: "平台会先检查旧 Terminal 是否仍存活，然后增加 attempt 并保留历史结果与事件。",
      okText: "重试",
      cancelText: "返回",
      onOk: () =>
        runAction(`retry-${execution.id}`, async () => {
          await executionApi.retry(execution.id);
          await load(true);
        }, "已安排重试"),
    });
  };

  const cancelExecution = (execution: ExecutionView) => {
    modal.confirm({
      title: `取消执行「${executionTypeLabel(execution.executionType)}」？`,
      content: "将终止对应终端并标记该执行为已取消。",
      okText: "取消执行",
      okButtonProps: { danger: true },
      cancelText: "返回",
      onOk: () =>
        runAction(`cancel-${execution.id}`, async () => {
          await executionApi.cancel(execution.id);
          await load(true);
        }, "执行已取消"),
    });
  };

  const sendMessage = async (executionId: string, text: string) => {
    try {
      await executionApi.message(executionId, text);
      message.success("消息已发送到终端并记录审计");
      await load(true);
    } catch (err) {
      message.error(errorText(err));
      throw err;
    }
  };

  const openRerunModal = () => {
    rerunSessionRef.current += 1;
    setRerunText("");
    setRerunAgent(undefined);
    setRerunAttachments([]);
    setRerunFileList([]);
    setRerunOpen(true);
  };

  const discardRerunUploads = (items: AttachmentView[]) => {
    for (const item of items) {
      if (item.taskId) continue;
      void attachmentApi.remove(item.id).catch(() => undefined);
    }
  };

  const closeRerunModal = () => {
    rerunSessionRef.current += 1;
    discardRerunUploads(rerunAttachments);
    setRerunOpen(false);
    setRerunText("");
    setRerunAgent(undefined);
    setRerunAttachments([]);
    setRerunFileList([]);
    setRerunUploading(false);
  };

  const handleRerunUpload = async (file: File) => {
    const maxBytes = me.config.maxAttachmentBytes;
    if (file.size > maxBytes) {
      message.error(`文件 ${file.name} 超过大小限制（最大 ${formatBytes(maxBytes)}）`);
      return;
    }
    setRerunUploading(true);
    const session = rerunSessionRef.current;
    try {
      const result = await attachmentApi.upload(file);
      if (rerunSessionRef.current !== session) {
        void attachmentApi.remove(result.attachment.id).catch(() => undefined);
        return;
      }
      setRerunAttachments((prev) => [...prev, result.attachment]);
      setRerunFileList((prev) => [
        ...prev,
        { uid: result.attachment.id, name: file.name, status: "done", size: file.size },
      ]);
      message.success(`已上传 ${file.name}`);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setRerunUploading(false);
    }
  };

  const removeRerunAttachment = async (attachmentId: string) => {
    const target = rerunAttachments.find((item) => item.id === attachmentId);
    try {
      if (target && !target.taskId) await attachmentApi.remove(target.id);
    } catch (err) {
      message.error(errorText(err));
      return;
    }
    setRerunAttachments((prev) => prev.filter((item) => item.id !== attachmentId));
    setRerunFileList((prev) => prev.filter((item) => item.uid !== attachmentId));
  };

  const submitRerun = async () => {
    const text = rerunText.trim();
    const hasSupplement = Boolean(text) || rerunAttachments.length > 0;
    setRerunSubmitting(true);
    try {
      const result = await taskApi.rerun(taskId, {
        ...(text ? { supplement: text } : {}),
        attachment_ids: rerunAttachments.map((item) => item.id),
        ...(rerunAgent ? { agent_type: rerunAgent } : {}),
      });
      // Attachments are now linked to the task; keep them and just reset modal state.
      rerunSessionRef.current += 1;
      setRerunOpen(false);
      setRerunText("");
      setRerunAgent(undefined);
      setRerunAttachments([]);
      setRerunFileList([]);
      setRerunUploading(false);
      setDetail(result);
      setReportRound(null);
      message.success(
        hasSupplement
          ? `已提交补充信息并开始第 ${result.task.currentRound} 轮分析`
          : `已开始第 ${result.task.currentRound} 轮分析`,
      );
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setRerunSubmitting(false);
    }
  };

  const completeTask = () => {
    modal.confirm({
      title: "标记任务为已完成？",
      content: "确认后平台将停止等待你的补充，清理该任务关联的终端、会话租约与远端工作目录，并记录打点信息。报告、证据与审计记录会保留。",
      okText: "标记完成并清理",
      cancelText: "返回",
      onOk: async () => {
        setBusy("complete");
        try {
          const result = await taskApi.complete(taskId);
          setDetail(result);
          if (result.task.cleanup.status === "completed") {
            message.success("任务已标记完成，相关资源已清理");
          } else {
            message.warning("任务已标记完成，但资源清理失败，可稍后重试清理");
          }
        } catch (err) {
          message.error(errorText(err));
        } finally {
          setBusy(null);
        }
      },
    });
  };

  const retryCleanup = async () => {
    setBusy("cleanup");
    try {
      const result = await taskApi.cleanup(taskId);
      setDetail(result);
      if (result.task.cleanup.status === "completed") {
        message.success("任务资源已清理完成");
      } else {
        message.warning("资源清理仍有失败项，请查看清理错误");
      }
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  if (loading && !detail) {
    return (
      <div className="page-card" style={{ textAlign: "center", padding: 60 }}>
        <Spin size="large" tip="正在加载任务..." />
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="page-card">
        <Alert
          type="error"
          showIcon
          message="加载任务失败"
          description={error ?? "任务不存在或无权访问"}
          action={<Button onClick={() => navigate("/tasks")}>返回列表</Button>}
        />
      </div>
    );
  }

  const { task, executions, report, events } = detail;
  const reportHistory = detail.reportHistory ?? (report ? [report] : []);
  const telemetry = detail.telemetry ?? fallbackTelemetry(task);
  const taskCleanup: TaskCleanupView = task.cleanup;
  const isDraft = task.status === "draft";
  const isCancelled = task.status === "cancelled";
  const isEditable = isDraft || isCancelled;
  const isActive =
    !TERMINAL_TASK_STATUSES.includes(task.status) && task.status !== "awaiting_confirmation";
  const isOwnerOrAdmin = me.user.role === "admin" || task.createdBy === me.user.id;
  const attachments = task.attachments ?? [];
  const items = task.items ?? [];
  const repositories = getTaskRepositories(task);
  const selectedReport =
    (reportRound !== null ? reportHistory.find((item) => item.round === reportRound) : null) ??
    report ??
    reportHistory[reportHistory.length - 1] ??
    null;
  const isHistoricalReport =
    selectedReport !== null && report !== null && selectedReport.round !== report.round;
  const isCurrentRound = (execution: ExecutionView) =>
    Math.max(1, execution.round ?? 1) === Math.max(1, task.currentRound ?? 1);

  const executionColumns: ColumnsType<ExecutionView> = [
    {
      title: "轮次",
      dataIndex: "round",
      key: "round",
      width: 80,
      render: (value: number | undefined) => <Tag color="blue">第 {value ?? 1} 轮</Tag>,
    },
    {
      title: "类型",
      dataIndex: "executionType",
      key: "executionType",
      width: 110,
      render: (value: string) => <Tag color="blue">{executionTypeLabel(value)}</Tag>,
    },
    {
      title: "状态",
      dataIndex: "status",
      key: "status",
      width: 110,
      render: (value: string) => <ExecutionStatusTag status={value} />,
    },
    {
      title: "Agent",
      dataIndex: "agentType",
      key: "agentType",
      width: 100,
      render: (value: string) => agentLabel(value),
    },
    {
      title: "机器",
      key: "machine",
      width: 130,
      render: (_value, record) => record.machineName || <span className="muted">未分配</span>,
    },
    {
      title: "尝试",
      key: "attempt",
      width: 80,
      render: (_value, record) => `${record.attempt} / ${record.maxAttempts}`,
    },
    {
      title: "开始时间",
      dataIndex: "startedAt",
      key: "startedAt",
      width: 165,
      render: (value: number | null) => formatTs(value),
    },
    {
      title: "结束时间",
      dataIndex: "finishedAt",
      key: "finishedAt",
      width: 165,
      render: (value: number | null) => formatTs(value),
    },
    {
      title: "错误 / 调度说明",
      key: "note",
      ellipsis: true,
      render: (_value, record) =>
        record.error ? (
          <Tooltip title={record.error}>
            <Typography.Text type="danger">{record.error}</Typography.Text>
          </Tooltip>
        ) : (
          <span className="muted">{record.schedulerReason ?? "-"}</span>
        ),
    },
    {
      title: "操作",
      key: "actions",
      width: 250,
      fixed: "right",
      render: (_value, record) => (
        <Space size={4} wrap>
          {record.session ? (
            record.session.processState === "finished" ||
            !isActiveExecution(record.status) ? (
              <Tooltip title="执行已结束，终端已自动清理；请展开该执行查看“终端输出归档”">
                <Button size="small" icon={<DesktopOutlined />} disabled>
                  终端
                </Button>
              </Tooltip>
            ) : (
              <Button size="small" icon={<DesktopOutlined />} onClick={() => setTerminalExec(record)}>
                终端
              </Button>
            )
          ) : null}
          {isActiveExecution(record.status) && isActive ? (
            <Button
              size="small"
              danger
              icon={<StopOutlined />}
              loading={busy === `cancel-${record.id}`}
              onClick={() => cancelExecution(record)}
            >
              取消
            </Button>
          ) : null}
          {!isActiveExecution(record.status) &&
          record.status !== "completed" &&
          record.attempt < record.maxAttempts &&
          isActive &&
          isCurrentRound(record) ? (
            <Button
              size="small"
              icon={<SyncOutlined />}
              loading={busy === `retry-${record.id}`}
              onClick={() => retryExecution(record)}
            >
              重试
            </Button>
          ) : null}
        </Space>
      ),
    },
  ];

  const taskEventColumns: ColumnsType<TaskEventItem> = [
    {
      title: "时间",
      dataIndex: "createdAt",
      key: "createdAt",
      width: 170,
      render: (value: number) => formatTs(value),
    },
    {
      title: "来源",
      dataIndex: "source",
      key: "source",
      width: 90,
      render: (value: string) => <Tag color={value === "task" ? "blue" : "purple"}>{value === "task" ? "任务" : "执行"}</Tag>,
    },
    {
      title: "事件",
      dataIndex: "eventType",
      key: "eventType",
      width: 170,
      render: (value: string) => (
        <span>
          <EventTypeLabel type={value} /> <span className="muted mono">{value}</span>
        </span>
      ),
    },
    {
      title: "Execution",
      dataIndex: "executionId",
      key: "executionId",
      width: 170,
      render: (value: string | null) => (value ? <span className="mono">{value.slice(0, 12)}…</span> : "-"),
    },
    {
      title: "详情",
      dataIndex: "payload",
      key: "payload",
      render: (value: Record<string, unknown> | null) => (
        <span className="mono" style={{ wordBreak: "break-word" }}>
          {value ? JSON.stringify(value) : "-"}
        </span>
      ),
    },
  ];

  return (
    <div>
      <div className="page-card" style={{ marginBottom: 16 }}>
        <div className="page-head" style={{ marginBottom: 10 }}>
          <Space align="center" wrap size={10}>
            <Button icon={<ArrowLeftOutlined />} onClick={() => navigate("/tasks")}>
              返回
            </Button>
            <h2 className="page-title" style={{ marginRight: 4 }}>
              {task.title}
            </h2>
            <TaskStatusTag status={task.status} />
          </Space>
          <Space wrap size={8}>
            <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load(true)}>
              刷新
            </Button>
            {isEditable && isOwnerOrAdmin ? (
              <>
                <Button
                  icon={<EditOutlined />}
                  onClick={() => navigate(`/tasks/${encodeURIComponent(task.id)}/edit`)}
                >
                  {isCancelled ? "编辑任务" : "编辑草稿"}
                </Button>
                <Select
                  size="middle"
                  value={agentType}
                  style={{ width: 150 }}
                  options={agentOptions}
                  onChange={setAgentType}
                />
                <Button
                  type="primary"
                  icon={<CaretRightOutlined />}
                  loading={busy === "start"}
                  onClick={() => void startTask()}
                >
                  {isCancelled ? "重新启动" : "启动任务"}
                </Button>
              </>
            ) : null}
            {isActive && isOwnerOrAdmin ? (
              <Button danger icon={<StopOutlined />} loading={busy === "cancel"} onClick={cancelTask}>
                取消任务
              </Button>
            ) : null}
            {(task.status === "awaiting_confirmation" || task.status === "failed") && isOwnerOrAdmin ? (
              <Button icon={<PlusOutlined />} onClick={openRerunModal}>
                补充信息并重新运行
              </Button>
            ) : null}
            {task.status === "failed" && isOwnerOrAdmin ? (
              <Button
                type="primary"
                icon={<SyncOutlined />}
                loading={busy === "rerun-direct"}
                onClick={rerunWithoutSupplement}
              >
                无需补充，重新运行
              </Button>
            ) : null}
            {task.status === "awaiting_confirmation" && isOwnerOrAdmin ? (
              <Button
                type="primary"
                icon={<CheckCircleOutlined />}
                loading={busy === "complete"}
                onClick={completeTask}
              >
                标记完成
              </Button>
            ) : null}
            {task.status === "completed" && taskCleanup.status !== "completed" && isOwnerOrAdmin ? (
              <Button
                icon={<ClearOutlined />}
                loading={busy === "cleanup"}
                onClick={() => void retryCleanup()}
              >
                重试清理
              </Button>
            ) : null}
          </Space>
        </div>
        {task.error ? <Alert type="error" showIcon message={task.error} style={{ marginBottom: 10 }} /> : null}
        {isCancelled ? (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 10 }}
            message="任务已取消"
            description="执行已停止，已产生的历史执行与报告会保留。可点击「编辑任务」修改内容，或直接点击「重新启动」；重新启动会保留历史轮次并启动新一轮分析（从未启动过的任务仍为第 1 轮）。"
          />
        ) : null}
        {task.status === "failed" ? (
          <Alert
            type="error"
            showIcon
            style={{ marginBottom: 10 }}
            message="任务执行失败"
            description="如果是环境问题导致失败且无需补充信息，可点击「无需补充，重新运行」直接创建新一轮分析；如需提供新线索或附件，请点击「补充信息并重新运行」。历史执行与报告会保留。"
          />
        ) : null}
        {task.status === "awaiting_confirmation" ? (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 10 }}
            message="分析报告已生成，等待确认"
            description="如果对当前报告不满意，可补充新的信息或附件后重新运行（保留历史轮次）；如果结论已满足需要，请点击「标记完成」，平台会清理终端、会话租约与远端工作目录并记录打点信息。"
          />
        ) : null}
        {task.status === "completed" && taskCleanup.status !== "completed" ? (
          <Alert
            type={taskCleanup.status === "failed" ? "error" : "warning"}
            showIcon
            style={{ marginBottom: 10 }}
            message={
              taskCleanup.status === "failed"
                ? "任务已完成，但相关资源清理失败"
                : "任务已完成，但相关资源尚未清理"
            }
            description={
              taskCleanup.errors.length > 0 ? (
                <div>
                  <div>错误：{taskCleanup.errors.join("；")}</div>
                  <div className="muted">可点击「重试清理」重新释放租约并删除残留终端与工作目录。</div>
                </div>
              ) : (
                "可点击「重试清理」重新释放租约并删除残留终端与工作目录。"
              )
            }
            action={
              isOwnerOrAdmin ? (
                <Button
                  size="small"
                  icon={<ClearOutlined />}
                  loading={busy === "cleanup"}
                  onClick={() => void retryCleanup()}
                >
                  重试清理
                </Button>
              ) : undefined
            }
          />
        ) : null}
        {error ? <Alert type="warning" showIcon message={`刷新失败：${error}`} style={{ marginBottom: 10 }} /> : null}
        <Descriptions size="small" column={{ xs: 1, sm: 2, lg: 4 }} colon={false}>
          <Descriptions.Item label="任务 ID">
            <span className="mono">{task.id}</span>
          </Descriptions.Item>
          <Descriptions.Item label="创建人">{task.createdByName || task.createdBy}</Descriptions.Item>
          <Descriptions.Item label="创建时间">{formatTs(task.createdAt)}</Descriptions.Item>
          <Descriptions.Item label="问题发生时间点">
            {task.occurredAt ? formatTs(Date.parse(task.occurredAt)) : "-"}
          </Descriptions.Item>
          <Descriptions.Item label="ROM 版本">{task.romVersion || "-"}</Descriptions.Item>
          <Descriptions.Item label="运行执行时长">
            {task.executionTimeoutSeconds !== null && task.executionTimeoutSeconds !== undefined
              ? `${task.executionTimeoutSeconds} 秒（${Math.round((task.executionTimeoutSeconds / 60) * 100) / 100} 分钟）`
              : `平台默认（${Math.round(me.config.defaultExecutionTimeoutSec / 60)} 分钟）`}
          </Descriptions.Item>
          <Descriptions.Item label="开始 / 结束">
            {formatTs(task.startedAt)} / {formatTs(task.finishedAt)}
          </Descriptions.Item>
          <Descriptions.Item label="当前轮次">
            第 {task.currentRound ?? 1} 轮（补充 {task.supplementCount ?? 0} 次 · 重跑 {task.rerunCount ?? 0} 次）
          </Descriptions.Item>
          <Descriptions.Item label="首次报告时间">{formatTs(task.firstReportAt)}</Descriptions.Item>
          <Descriptions.Item label="确认信息">
            {task.confirmedAt ? `${formatTs(task.confirmedAt)}${task.confirmedBy ? ` · ${task.confirmedBy}` : ""}` : "-"}
          </Descriptions.Item>
          <Descriptions.Item label="资源清理">
            <Space size={6}>
              <CleanupStatusTag status={taskCleanup.status} />
              <span className="muted">尝试 {taskCleanup.attempts} 次</span>
            </Space>
          </Descriptions.Item>
        </Descriptions>
      </div>

      <div className="page-card">
        <Tabs
          activeKey={activeTab}
          onChange={setActiveTab}
          items={[
            {
              key: "overview",
              label: "概览",
              children: (
                <div>
                  <div className="report-section">
                    <h4>问题描述</h4>
                    <div className="task-description">{task.description || "（无描述）"}</div>
                  </div>
                  <div className="report-section">
                    <h4>代码仓库（{repositories.length}）</h4>
                    {repositories.length > 0 ? (
                      <Space direction="vertical" style={{ width: "100%" }} size={8}>
                        {repositories.map((repo, index) => (
                          <div className="result-block" key={`${repo.url}-${index}`}>
                            <Space wrap size={8}>
                              <Tag color="blue">#{index + 1}</Tag>
                              <span className="mono">{repo.url}</span>
                            </Space>
                            <div className="muted" style={{ marginTop: 4 }}>
                              分支：<span className="mono">{repo.branch || "-"}</span> · Commit：
                              <span className="mono">{repo.commit || "-"}</span>
                            </div>
                          </div>
                        ))}
                      </Space>
                    ) : (
                      <span className="muted">未提供仓库</span>
                    )}
                  </div>
                  <div className="report-section">
                    <h4>轮次与资源清理</h4>
                    <Descriptions size="small" bordered column={{ xs: 1, sm: 2, lg: 3 }}>
                      <Descriptions.Item label="当前轮次 / 总轮次">
                        第 {telemetry.currentRound} 轮 / 共 {telemetry.totalRounds} 轮
                      </Descriptions.Item>
                      <Descriptions.Item label="补充次数">{task.supplementCount ?? 0}</Descriptions.Item>
                      <Descriptions.Item label="重跑次数">{task.rerunCount ?? 0}</Descriptions.Item>
                      <Descriptions.Item label="清理状态">
                        <CleanupStatusTag status={taskCleanup.status} />
                      </Descriptions.Item>
                      <Descriptions.Item label="清理尝试">{taskCleanup.attempts} 次</Descriptions.Item>
                      <Descriptions.Item label="清理时间">{formatTs(taskCleanup.cleanedAt)}</Descriptions.Item>
                      <Descriptions.Item label="释放租约 / 关闭会话">
                        {taskCleanup.releasedLeases} / {taskCleanup.sessionsClosed}
                      </Descriptions.Item>
                      <Descriptions.Item label="终端发现 / 移除">
                        {taskCleanup.terminalsFound} / {taskCleanup.terminalsRemoved}
                      </Descriptions.Item>
                      <Descriptions.Item label="工作目录清理">
                        {taskCleanup.workspaces.length === 0
                          ? "未涉及"
                          : `已删除 ${taskCleanup.workspaces.filter((w) => w.status === "removed").length} · 不存在 ${taskCleanup.workspaces.filter((w) => w.status === "skipped").length} · 失败 ${taskCleanup.workspaces.filter((w) => w.status === "failed").length}`}
                      </Descriptions.Item>
                    </Descriptions>
                    {taskCleanup.errors.length > 0 ? (
                      <Alert
                        type="error"
                        showIcon
                        style={{ marginTop: 8 }}
                        message="资源清理错误"
                        description={taskCleanup.errors.join("；")}
                      />
                    ) : null}
                    {taskCleanup.workspaces.length > 0 ? (
                      <Table<TaskCleanupWorkspaceView>
                        style={{ marginTop: 8 }}
                        rowKey={(record) => `${record.machineId}-${record.path}`}
                        size="small"
                        pagination={false}
                        dataSource={taskCleanup.workspaces}
                        columns={[
                          {
                            title: "机器",
                            key: "machine",
                            render: (_value, record) =>
                              `${record.machineName}${record.hcName ? ` (${record.hcName})` : ""}`,
                          },
                          {
                            title: "工作目录",
                            dataIndex: "path",
                            key: "path",
                            render: (value: string) => <span className="mono">{value || "-"}</span>,
                          },
                          {
                            title: "状态",
                            dataIndex: "status",
                            key: "status",
                            width: 100,
                            render: (value: string) => {
                              const map: Record<string, { color: string; label: string }> = {
                                removed: { color: "success", label: "已删除" },
                                skipped: { color: "default", label: "不存在" },
                                failed: { color: "error", label: "失败" },
                              };
                              const meta = map[value] ?? { color: "default", label: value };
                              return <Tag color={meta.color}>{meta.label}</Tag>;
                            },
                          },
                          {
                            title: "错误",
                            dataIndex: "error",
                            key: "error",
                            render: (value: string | null | undefined) =>
                              value ? <Typography.Text type="danger">{value}</Typography.Text> : "-",
                          },
                        ]}
                      />
                    ) : null}
                  </div>
                  {items.length > 0 ? (
                    <div className="report-section">
                      <h4>任务条目（{items.length}）</h4>
                      {items.map((item) => (
                        <div key={item.id} className="result-block" style={{ marginBottom: 8 }}>
                          <Tag>{item.category}</Tag>
                          <span className="mono" style={{ wordBreak: "break-word" }}>
                            {JSON.stringify(item.content)}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  <div className="report-section">
                    <h4>附件（{attachments.length}）</h4>
                    {attachments.length === 0 ? (
                      <span className="muted">无附件</span>
                    ) : (
                      <Table
                        rowKey="id"
                        size="small"
                        pagination={false}
                        dataSource={attachments}
                        columns={[
                          {
                            title: "文件名",
                            dataIndex: "filename",
                            key: "filename",
                            render: (value: string, record) => (
                              <a href={attachmentApi.downloadUrl(record.id)} target="_blank" rel="noreferrer">
                                {value}
                              </a>
                            ),
                          },
                          {
                            title: "类型",
                            dataIndex: "contentType",
                            key: "contentType",
                            width: 160,
                            render: (value: string) => <span className="mono">{value}</span>,
                          },
                          {
                            title: "大小",
                            dataIndex: "size",
                            key: "size",
                            width: 100,
                            render: (value: number) => formatBytes(value),
                          },
                          {
                            title: "安全扫描",
                            key: "scan",
                            width: 130,
                            render: (_value, record) => (
                              <Tooltip title={record.scanDetail || record.scanStatus}>
                                <Tag color={record.scanStatus === "clean" || record.scanStatus === "passed" ? "success" : "warning"}>
                                  {record.scanStatus}
                                </Tag>
                              </Tooltip>
                            ),
                          },
                          {
                            title: "校验和",
                            dataIndex: "checksum",
                            key: "checksum",
                            width: 150,
                            render: (value: string) => <span className="mono">{value.slice(0, 16)}</span>,
                          },
                          {
                            title: "上传时间",
                            dataIndex: "createdAt",
                            key: "createdAt",
                            width: 165,
                            render: (value: number) => formatTs(value),
                          },
                        ]}
                      />
                    )}
                  </div>
                  {executions.length > 0 ? (
                    <div className="report-section">
                      <h4>执行计划</h4>
                      <Space wrap size={8}>
                        {executions.map((execution) => (
                          <Tag key={execution.id} color="blue">
                            {executionTypeLabel(execution.executionType)} · {execution.status}
                          </Tag>
                        ))}
                      </Space>
                    </div>
                  ) : null}
                </div>
              ),
            },
            {
              key: "executions",
              label: `执行（${executions.length}）`,
              children: (
                <Table<ExecutionView>
                  rowKey="id"
                  size="middle"
                  loading={loading}
                  columns={executionColumns}
                  dataSource={executions}
                  pagination={false}
                  scroll={{ x: 1200 }}
                  locale={{ emptyText: "尚未生成执行计划，启动任务后由 Planner 自动规划" }}
                  expandable={{
                    expandedRowRender: (record) => <ExecutionExpanded execution={record} onMessage={sendMessage} />,
                    rowExpandable: () => true,
                  }}
                />
              ),
            },
            {
              key: "report",
              label: "报告",
              children: selectedReport ? (
                <div>
                  {reportHistory.length > 0 ? (
                    <Space wrap size={10} style={{ marginBottom: 12 }}>
                      <span>报告轮次：</span>
                      <Select
                        value={selectedReport.round}
                        style={{ width: 220 }}
                        onChange={(value) => setReportRound(value)}
                        options={reportHistory.map((item) => ({
                          value: item.round,
                          label: `第 ${item.round} 轮 · ${item.generatedBy === "deterministic" ? "确定性聚合" : "摘要 Agent"} · ${formatTs(item.createdAt)}`,
                        }))}
                      />
                      {isHistoricalReport ? (
                        <Tag color="gold">历史轮次（只读）</Tag>
                      ) : (
                        <Tag color="success">当前最新轮次</Tag>
                      )}
                      {report ? (
                        <span className="muted">当前最新为第 {report.round ?? 1} 轮</span>
                      ) : null}
                    </Space>
                  ) : null}
                  {isHistoricalReport ? (
                    <Alert
                      type="info"
                      showIcon
                      style={{ marginBottom: 12 }}
                      message="正在查看历史轮次的报告；如需查看最新结论请切换回当前轮次。"
                    />
                  ) : null}
                  <ReportPanel report={selectedReport} />
                </div>
              ) : (
                <Empty description="分析完成后自动生成报告，等待确认或补充信息后重跑（包含 facts / inferences / unknowns 与证据来源）" />
              ),
            },
            {
              key: "telemetry",
              label: "打点",
              children: <TelemetryPanel telemetry={telemetry} cleanup={taskCleanup} />,
            },
            {
              key: "events",
              label: `事件（${events.length}）`,
              children: (
                <Table<TaskEventItem>
                  rowKey="id"
                  size="small"
                  columns={taskEventColumns}
                  dataSource={events}
                  pagination={{ pageSize: 30, showSizeChanger: false, hideOnSinglePage: true }}
                  scroll={{ x: 900 }}
                  locale={{ emptyText: "暂无事件" }}
                />
              ),
            },
          ]}
        />
      </div>

      {terminalExec && terminalExec.session ? (
        <Modal
          open
          width={1080}
          title={
            <Space>
              <DesktopOutlined />
              <span>
                终端 · {executionTypeLabel(terminalExec.executionType)} · {terminalExec.machineName || "未知机器"}
              </span>
              <span className="muted mono">{terminalExec.terminalAddress}</span>
            </Space>
          }
          footer={null}
          destroyOnClose
          onCancel={() => setTerminalExec(null)}
        >
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 10 }}
            message={
              <span>
                终端默认只读观察；点击「接管终端」获取控制租约（{me.config.leaseSeconds}s 自动续租，同一时间仅一个控制者），所有输入与接管操作均写入审计日志。
                {terminalExec.status === "running" ? " 执行完成后终端会被平台自动清理。" : ""}
              </span>
            }
          />
          <TerminalView sessionId={terminalExec.session.id} height={520} />
        </Modal>
      ) : null}

      <Modal
        open={rerunOpen}
        width={720}
        title="补充信息并重新运行"
        okText="提交并重新运行"
        cancelText="取消"
        confirmLoading={rerunSubmitting}
        okButtonProps={{ disabled: rerunUploading }}
        onOk={() => void submitRerun()}
        onCancel={() => {
          if (rerunSubmitting) return;
          closeRerunModal();
        }}
        destroyOnClose
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 14 }}
          message={`当前为第 ${task.currentRound ?? 1} 轮；提交后将创建第 ${(task.currentRound ?? 1) + 1} 轮分析，旧轮次报告与执行历史会保留。`}
          description="可填写补充说明或上传新的日志、截图等附件；如果只是环境问题导致失败且无需补充，也可直接留空提交，按当前任务内容重新运行。"
        />
        <div style={{ marginBottom: 14 }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>补充说明</div>
          <Input.TextArea
            rows={6}
            maxLength={20000}
            showCount
            value={rerunText}
            onChange={(event) => setRerunText(event.target.value)}
            placeholder="例如：上一轮报告没有覆盖 3 点之后的日志；补充附件中包含新的错误堆栈，请重点核查超时重试逻辑..."
          />
        </div>
        <div style={{ marginBottom: 14 }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>
            补充附件（可选，单个文件 ≤ {formatBytes(me.config.maxAttachmentBytes)}）
          </div>
          <Upload.Dragger
            multiple
            fileList={rerunFileList}
            disabled={rerunUploading || rerunSubmitting}
            beforeUpload={(file) => {
              void handleRerunUpload(file as unknown as File);
              return false;
            }}
            onRemove={(file) => {
              void removeRerunAttachment(file.uid);
              return false;
            }}
            showUploadList={{ showPreviewIcon: false }}
          >
            <p className="ant-upload-drag-icon">
              <InboxOutlined />
            </p>
            <p className="ant-upload-text">
              {rerunUploading ? "正在上传，请稍候..." : "点击或拖拽文件到此处上传"}
            </p>
            <p className="ant-upload-hint">
              新上传的附件会关联到当前任务并纳入新一轮分析；关闭弹窗时未提交的附件会自动清理。
            </p>
          </Upload.Dragger>
          {rerunAttachments.length > 0 ? (
            <Space direction="vertical" style={{ width: "100%", marginTop: 8 }} size={6}>
              {rerunAttachments.map((item) => (
                <div
                  key={item.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    border: "1px solid #e5e9f2",
                    borderRadius: 8,
                    padding: "6px 10px",
                    background: "#f8fafc",
                  }}
                >
                  <Space wrap size={8}>
                    <span style={{ fontWeight: 500 }}>{item.filename}</span>
                    <span className="muted">{formatBytes(item.size)}</span>
                    <span className="muted mono">{item.contentType}</span>
                  </Space>
                  <Button
                    size="small"
                    danger
                    type="text"
                    icon={<DeleteOutlined />}
                    onClick={() => void removeRerunAttachment(item.id)}
                  >
                    移除
                  </Button>
                </div>
              ))}
            </Space>
          ) : null}
        </div>
        <div>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>分析 Agent（可选）</div>
          <Select
            allowClear
            value={rerunAgent}
            style={{ width: 260 }}
            placeholder="默认沿用上一轮使用的 Agent"
            options={agentOptions}
            onChange={(value) => setRerunAgent(value)}
          />
          <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
            留空时沿用上一轮分析执行使用的 Agent；若上一轮无可用记录则使用默认 Agent（{me.config.defaultAgent}）。
          </div>
        </div>
      </Modal>
    </div>
  );
}
