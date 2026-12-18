import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  App as AntApp,
  Badge,
  Button,
  Card,
  Col,
  Descriptions,
  Row,
  Space,
  Statistic,
  Table,
  Tabs,
  Tag,
  Typography,
} from "antd";
import { CloudDownloadOutlined, ReloadOutlined } from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import type { AlertView, MachineView } from "@platform/shared";
import { errorText, formatBytes, formatTs, opsApi, type HcStatusResponse, type MetricsResponse } from "./api";
import { MachineStatusTag } from "./ui";
import type { PageProps } from "./App";

type BackupItem = MetricsResponse["backups"][number];

const SEVERITY_COLOR: Record<string, string> = { info: "blue", warning: "orange", critical: "red" };

export function OpsPage(_props: PageProps) {
  const { message } = AntApp.useApp();
  const [metrics, setMetrics] = useState<MetricsResponse | null>(null);
  const [hcStatus, setHcStatus] = useState<HcStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [backingUp, setBackingUp] = useState(false);
  const [hcLoading, setHcLoading] = useState(false);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const [metricsRes, hcRes] = await Promise.all([opsApi.metrics(), opsApi.hcStatus().catch(() => null)]);
        setMetrics(metricsRes);
        if (hcRes) setHcStatus(hcRes);
        setError(null);
      } catch (err) {
        const text = errorText(err);
        setError(text);
        if (!silent) message.error(text);
      } finally {
        setLoading(false);
      }
    },
    [message],
  );

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  const refreshHc = async () => {
    setHcLoading(true);
    try {
      const data = await opsApi.hcStatus();
      setHcStatus(data);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setHcLoading(false);
    }
  };

  const resolveAlert = async (alert: AlertView) => {
    setResolvingId(alert.id);
    try {
      await opsApi.resolveAlert(alert.id);
      message.success("告警已标记为解决");
      await load(true);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setResolvingId(null);
    }
  };

  const createBackup = async () => {
    setBackingUp(true);
    try {
      const result = await opsApi.createBackup("manual");
      message.success(`备份完成：${result.backup.path}（${formatBytes(result.backup.size)}）`);
      await load(true);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setBackingUp(false);
    }
  };

  const m = metrics?.metrics;
  const alertColumns: ColumnsType<AlertView> = [
    {
      title: "级别",
      dataIndex: "severity",
      key: "severity",
      width: 90,
      render: (value: string) => <Tag color={SEVERITY_COLOR[value] ?? "default"}>{value}</Tag>,
    },
    {
      title: "来源",
      dataIndex: "source",
      key: "source",
      width: 130,
      render: (value: string) => <span className="mono">{value}</span>,
    },
    { title: "内容", dataIndex: "message", key: "message", render: (value: string) => <span style={{ whiteSpace: "pre-wrap" }}>{value}</span> },
    {
      title: "状态",
      dataIndex: "status",
      key: "status",
      width: 90,
      render: (value: string) => (value === "open" ? <Badge status="error" text="open" /> : <Badge status="success" text="resolved" />),
    },
    {
      title: "触发时间",
      dataIndex: "createdAt",
      key: "createdAt",
      width: 165,
      render: (value: number) => formatTs(value),
    },
    {
      title: "解决时间",
      dataIndex: "resolvedAt",
      key: "resolvedAt",
      width: 165,
      render: (value: number | null) => formatTs(value),
    },
    {
      title: "操作",
      key: "actions",
      width: 100,
      render: (_value, record) =>
        record.status === "open" ? (
          <Button size="small" loading={resolvingId === record.id} onClick={() => void resolveAlert(record)}>
            解决
          </Button>
        ) : null,
    },
  ];

  const backupColumns: ColumnsType<BackupItem> = [
    {
      title: "备份 ID",
      dataIndex: "id",
      key: "id",
      width: 200,
      render: (value: string) => <span className="mono">{value}</span>,
    },
    { title: "路径", dataIndex: "path", key: "path", render: (value: string) => <span className="mono">{value}</span> },
    { title: "大小", dataIndex: "size", key: "size", width: 100, render: (value: number) => formatBytes(value) },
    { title: "备注", dataIndex: "note", key: "note", width: 120, render: (value: string | null) => value || "-" },
    { title: "创建时间", dataIndex: "createdAt", key: "createdAt", width: 170, render: (value: number) => formatTs(value) },
  ];

  const machineColumns: ColumnsType<MachineView> = [
    {
      title: "机器",
      key: "name",
      render: (_value, record) => (
        <Space>
          <span>{record.displayName}</span>
          <span className="muted mono">{record.hcName ?? "local"}</span>
        </Space>
      ),
    },
    { title: "状态", key: "status", width: 110, render: (_value, record) => <MachineStatusTag status={record.status} /> },
    { title: "并发", key: "conc", width: 90, render: (_value, record) => `${record.activeCount} / ${record.maxConcurrent}` },
    { title: "Agent", key: "agents", render: (_value, record) => record.agentTypes.join(", ") || "-" },
    {
      title: "健康检查",
      key: "health",
      width: 180,
      render: (_value, record) => formatTs(record.lastHealthAt),
    },
    { title: "错误", dataIndex: "healthError", key: "healthError", render: (value: string | null) => value || <span className="muted">-</span> },
  ];

  const compat = hcStatus?.compatibility;
  const metricsGrid = (
    <>
      <Row gutter={[12, 12]} style={{ marginBottom: 16 }}>
        <Col xs={12} sm={8} lg={4}>
          <Card size="small">
            <Statistic title="任务总数" value={m?.totalTasks ?? 0} loading={loading && !metrics} />
          </Card>
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <Card size="small">
            <Statistic title="执行总数" value={m?.totalExecutions ?? 0} loading={loading && !metrics} />
          </Card>
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <Card size="small">
            <Statistic
              title="活跃执行"
              value={m?.activeExecutions ?? 0}
              valueStyle={{ color: (m?.activeExecutions ?? 0) > 0 ? "#2563eb" : undefined }}
            />
          </Card>
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <Card size="small">
            <Statistic
              title="未解决告警"
              value={m?.openAlerts ?? 0}
              valueStyle={{ color: (m?.openAlerts ?? 0) > 0 ? "#dc2626" : "#16a34a" }}
            />
          </Card>
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <Card size="small">
            <Statistic title="用户数" value={m?.totalUsers ?? 0} />
          </Card>
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <Card size="small">
            <Statistic title="附件数" value={m?.totalAttachments ?? 0} />
          </Card>
        </Col>
      </Row>
      <Row gutter={[12, 12]} style={{ marginBottom: 16 }}>
        <Col xs={24} lg={12}>
          <Card size="small" title="任务状态分布">
            <Space wrap size={8}>
              {Object.entries(m?.tasksByStatus ?? {}).map(([status, count]) => (
                <Tag key={status}>
                  {status}: {count}
                </Tag>
              ))}
              {Object.keys(m?.tasksByStatus ?? {}).length === 0 ? <span className="muted">暂无数据</span> : null}
            </Space>
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card size="small" title="执行状态分布">
            <Space wrap size={8}>
              {Object.entries(m?.executionsByStatus ?? {}).map(([status, count]) => (
                <Tag key={status}>
                  {status}: {count}
                </Tag>
              ))}
              {Object.keys(m?.executionsByStatus ?? {}).length === 0 ? <span className="muted">暂无数据</span> : null}
            </Space>
          </Card>
        </Col>
      </Row>
      <Row gutter={[12, 12]} style={{ marginBottom: 16 }}>
        <Col xs={24} lg={12}>
          <Card size="small" title="服务进程">
            <Descriptions size="small" column={2}>
              <Descriptions.Item label="PID">{m?.process?.pid ?? "-"}</Descriptions.Item>
              <Descriptions.Item label="Node">{m?.process?.node ?? "-"}</Descriptions.Item>
              <Descriptions.Item label="运行时长">{m?.process ? `${Math.floor(m.process.uptimeSec / 60)} 分钟` : "-"}</Descriptions.Item>
              <Descriptions.Item label="RSS">{formatBytes(m?.process?.rssBytes)}</Descriptions.Item>
              <Descriptions.Item label="堆内存">{formatBytes(m?.process?.heapUsedBytes)}</Descriptions.Item>
              <Descriptions.Item label="保留策略清理">
                {m?.retention ? formatTs(Number(m.retention.at ?? 0)) : "尚未执行"}
              </Descriptions.Item>
            </Descriptions>
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card size="small" title="herdr-core 连接">
            <Descriptions size="small" column={2}>
              <Descriptions.Item label="连接状态">
                {m?.hc?.connected ? <Tag color="success">已连接</Tag> : <Tag color="error">未连接</Tag>}
              </Descriptions.Item>
              <Descriptions.Item label="版本">{m?.hc?.version ?? "-"}</Descriptions.Item>
              <Descriptions.Item label="Generation">{m?.hc?.generation ?? "-"}</Descriptions.Item>
              <Descriptions.Item label="Sequence">{m?.hc?.sequence ?? "-"}</Descriptions.Item>
            </Descriptions>
          </Card>
        </Col>
      </Row>
    </>
  );

  return (
    <div className="page-card">
      <div className="page-head">
        <div>
          <h2 className="page-title">运维监控</h2>
          <div className="page-subtitle">指标、HC 兼容性、告警、备份与保留策略</div>
        </div>
        <Space>
          <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
            刷新
          </Button>
        </Space>
      </div>
      {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} /> : null}
      <Tabs
        defaultActiveKey="overview"
        items={[
          {
            key: "overview",
            label: "总览",
            children: metricsGrid,
          },
          {
            key: "hc",
            label: "HC 兼容性",
            children: (
              <div>
                <Space style={{ marginBottom: 12 }}>
                  <Button loading={hcLoading} onClick={() => void refreshHc()}>
                    重新检测
                  </Button>
                </Space>
                {compat ? (
                  <>
                    {compat.ok ? (
                      <Alert type="success" showIcon message="HC 版本与 Schema 基线兼容" style={{ marginBottom: 12 }} />
                    ) : (
                      <Alert
                        type="warning"
                        showIcon
                        message="HC 兼容性检查未通过"
                        description={
                          <div>
                            {compat.warnings.length > 0 ? (
                              <ul style={{ margin: "4px 0 8px", paddingLeft: 18 }}>
                                {compat.warnings.map((warning, index) => (
                                  <li key={index}>{warning}</li>
                                ))}
                              </ul>
                            ) : null}
                            {compat.missingMethods.length > 0 ? (
                              <div>缺失方法：{compat.missingMethods.join(", ")}</div>
                            ) : null}
                          </div>
                        }
                        style={{ marginBottom: 12 }}
                      />
                    )}
                    <Descriptions bordered size="small" column={2} style={{ marginBottom: 14 }}>
                      <Descriptions.Item label="HC 版本">{compat.version || "-"}</Descriptions.Item>
                      <Descriptions.Item label="期望版本">{compat.expectedVersion}</Descriptions.Item>
                      <Descriptions.Item label="Schema 基线版本">{compat.schemaBaselineVersion ?? "-"}</Descriptions.Item>
                      <Descriptions.Item label="Generation">{compat.generation ?? "-"}</Descriptions.Item>
                      <Descriptions.Item label="缺失方法" span={2}>
                        {compat.missingMethods.length > 0 ? compat.missingMethods.join(", ") : "无"}
                      </Descriptions.Item>
                    </Descriptions>
                  </>
                ) : (
                  <Alert type="info" showIcon message="尚未获取 HC 兼容性信息" style={{ marginBottom: 12 }} />
                )}
                <Typography.Title level={5}>HC hello</Typography.Title>
                <pre className="output-pre" style={{ marginBottom: 14 }}>
                  {hcStatus?.hello ? JSON.stringify(hcStatus.hello, null, 2) : "（未连接）"}
                </pre>
                <Typography.Title level={5}>HC server status</Typography.Title>
                <pre className="output-pre" style={{ marginBottom: 14 }}>
                  {hcStatus?.status ? JSON.stringify(hcStatus.status, null, 2) : "（未连接）"}
                </pre>
                <Typography.Title level={5}>已安装模板（{hcStatus?.templates.length ?? 0}）</Typography.Title>
                <Table
                  rowKey="name"
                  size="small"
                  pagination={false}
                  dataSource={hcStatus?.templates ?? []}
                  columns={[
                    { title: "名称", dataIndex: "name", key: "name", width: 200, render: (value: string) => <span className="mono">{value}</span> },
                    { title: "描述", dataIndex: "description", key: "description", width: 220 },
                    { title: "命令", dataIndex: "command", key: "command", render: (value: string) => <span className="mono">{value}</span> },
                  ]}
                />
              </div>
            ),
          },
          {
            key: "alerts",
            label: `告警（${metrics?.alerts.length ?? 0}）`,
            children: (
              <Table<AlertView>
                rowKey="id"
                size="small"
                loading={loading && !metrics}
                columns={alertColumns}
                dataSource={metrics?.alerts ?? []}
                pagination={{ pageSize: 15, showSizeChanger: false, hideOnSinglePage: true }}
                locale={{ emptyText: "暂无未解决告警" }}
              />
            ),
          },
          {
            key: "backups",
            label: `备份（${metrics?.backups.length ?? 0}）`,
            children: (
              <div>
                <Space style={{ marginBottom: 12 }}>
                  <Button
                    type="primary"
                    icon={<CloudDownloadOutlined />}
                    loading={backingUp}
                    onClick={() => void createBackup()}
                  >
                    立即备份
                  </Button>
                  <span className="muted" style={{ fontSize: 12 }}>
                    使用 SQLite VACUUM INTO 生成一致性快照，自动保留最近 10 个备份
                  </span>
                </Space>
                <Table<BackupItem>
                  rowKey="id"
                  size="small"
                  loading={loading && !metrics}
                  columns={backupColumns}
                  dataSource={metrics?.backups ?? []}
                  pagination={false}
                  scroll={{ x: 800 }}
                  locale={{ emptyText: "暂无备份" }}
                />
              </div>
            ),
          },
          {
            key: "machines",
            label: "机器状态",
            children: (
              <Table<MachineView>
                rowKey="id"
                size="small"
                columns={machineColumns}
                dataSource={metrics?.machines ?? []}
                pagination={false}
                locale={{ emptyText: "暂无机器" }}
              />
            ),
          },
        ]}
      />
    </div>
  );
}
