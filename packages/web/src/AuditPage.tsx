import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, App as AntApp, Button, Input, Select, Space, Table, Tag } from "antd";
import { ReloadOutlined } from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import type { AuditLogView } from "@platform/shared";
import { auditApi, errorText, formatTs } from "./api";
import type { PageProps } from "./App";

export function AuditPage(_props: PageProps) {
  const { message } = AntApp.useApp();
  const [logs, setLogs] = useState<AuditLogView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<string>("");
  const [keyword, setKeyword] = useState("");

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const data = await auditApi.list(action || undefined, 500);
        setLogs(data.logs);
        setError(null);
      } catch (err) {
        const text = errorText(err);
        setError(text);
        if (!silent) message.error(text);
      } finally {
        setLoading(false);
      }
    },
    [action, message],
  );

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  const actionOptions = useMemo(() => {
    const set = new Set<string>();
    for (const log of logs) set.add(log.action);
    const options = [{ value: "", label: "全部操作" }];
    for (const item of Array.from(set).sort()) options.push({ value: item, label: item });
    return options;
  }, [logs]);

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return logs;
    return logs.filter((log) => {
      const haystack = `${log.username ?? ""} ${log.action} ${log.resourceType} ${log.resourceId ?? ""} ${JSON.stringify(log.detail ?? {})}`.toLowerCase();
      return haystack.includes(kw);
    });
  }, [logs, keyword]);

  const columns: ColumnsType<AuditLogView> = [
    {
      title: "时间",
      dataIndex: "createdAt",
      key: "createdAt",
      width: 170,
      render: (value: number) => formatTs(value),
    },
    {
      title: "操作人",
      key: "user",
      width: 140,
      render: (_value, record) => record.username || <span className="muted">system</span>,
    },
    {
      title: "动作",
      dataIndex: "action",
      key: "action",
      width: 190,
      render: (value: string) => <Tag color="blue">{value}</Tag>,
    },
    {
      title: "资源",
      key: "resource",
      width: 230,
      render: (_value, record) => (
        <span>
          <Tag>{record.resourceType}</Tag>
          <span className="mono">{record.resourceId ?? "-"}</span>
        </span>
      ),
    },
    {
      title: "来源 IP",
      dataIndex: "ip",
      key: "ip",
      width: 130,
      render: (value: string | null) => <span className="mono">{value || "-"}</span>,
    },
    {
      title: "详情",
      dataIndex: "detail",
      key: "detail",
      render: (value: Record<string, unknown> | null) => (
        <span className="mono" style={{ wordBreak: "break-word" }}>
          {value ? JSON.stringify(value) : "-"}
        </span>
      ),
    },
  ];

  return (
    <div className="page-card">
      <div className="page-head">
        <div>
          <h2 className="page-title">审计日志</h2>
          <div className="page-subtitle">登录、任务操作、终端接管与输入、机器配置、告警与备份等敏感操作均留痕（最近 500 条）</div>
        </div>
        <Space wrap>
          <Select
            style={{ width: 200 }}
            value={action}
            options={actionOptions}
            onChange={setAction}
            showSearch
            optionFilterProp="label"
          />
          <Input.Search
            allowClear
            placeholder="搜索操作人 / 资源 / 详情"
            style={{ width: 240 }}
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
          />
          <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
            刷新
          </Button>
        </Space>
      </div>
      {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} /> : null}
      <Table<AuditLogView>
        rowKey="id"
        size="small"
        loading={loading}
        columns={columns}
        dataSource={filtered}
        scroll={{ x: 1150 }}
        pagination={{ pageSize: 20, showSizeChanger: false, hideOnSinglePage: true }}
        locale={{ emptyText: "暂无审计记录" }}
      />
    </div>
  );
}
