import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Input, Select, Space, Table, Typography, App as AntApp } from "antd";
import { EditOutlined, EyeOutlined, PlusOutlined, ReloadOutlined } from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import type { TaskView } from "@platform/shared";
import { getTaskRepositories } from "@platform/shared";
import { errorText, formatTs, taskApi } from "./api";
import { navigate } from "./nav";
import { TaskStatusTag } from "./ui";
import type { PageProps } from "./App";

export function TaskListPage({ me }: PageProps) {
  const { message } = AntApp.useApp();
  const [tasks, setTasks] = useState<TaskView[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [keyword, setKeyword] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const data = await taskApi.list();
        setTasks(data.tasks);
      } catch (err) {
        if (!silent) message.error(errorText(err));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [message],
  );

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load(true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [load]);

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return tasks.filter((task) => {
      if (statusFilter !== "all" && task.status !== statusFilter) return false;
      if (!kw) return true;
      return (
        task.title.toLowerCase().includes(kw) ||
        task.id.toLowerCase().includes(kw) ||
        getTaskRepositories(task).some((repo) => repo.url.toLowerCase().includes(kw)) ||
        (task.createdByName ?? "").toLowerCase().includes(kw) ||
        (task.createdBy ?? "").toLowerCase().includes(kw)
      );
    });
  }, [tasks, keyword, statusFilter]);

  const columns: ColumnsType<TaskView> = [
    {
      title: "标题",
      dataIndex: "title",
      key: "title",
      render: (_value, record) => (
        <Space direction="vertical" size={0}>
          <Typography.Link onClick={() => navigate(`/tasks/${encodeURIComponent(record.id)}`)}>
            {record.title}
          </Typography.Link>
          <span className="muted mono">{record.id}</span>
        </Space>
      ),
    },
    {
      title: "状态",
      dataIndex: "status",
      key: "status",
      width: 110,
      render: (value: string) => <TaskStatusTag status={value} />,
    },
    {
      title: "轮次",
      key: "round",
      width: 120,
      render: (_value, record) => (
        <Space direction="vertical" size={0}>
          <span>第 {record.currentRound ?? 1} 轮</span>
          {(record.supplementCount ?? 0) > 0 || (record.rerunCount ?? 0) > 0 ? (
            <span className="muted" style={{ fontSize: 12 }}>
              补充 {record.supplementCount ?? 0} · 重跑 {record.rerunCount ?? 0}
            </span>
          ) : null}
        </Space>
      ),
    },
    {
      title: "创建人",
      key: "creator",
      width: 130,
      render: (_value, record) => record.createdByName || record.createdBy,
    },
    {
      title: "仓库",
      key: "repository",
      width: 260,
      ellipsis: true,
      render: (_value, record) => {
        const repositories = getTaskRepositories(record);
        if (repositories.length === 0) return <span className="muted">-</span>;
        const first = repositories[0]!;
        const title = repositories
          .map((repo) => `${repo.url}${repo.branch ? `@${repo.branch}` : ""}`)
          .join("\n");
        return (
          <span className="mono" title={title}>
            {first.url}
            {first.branch ? `@${first.branch}` : ""}
            {repositories.length > 1 ? <span className="muted"> 等 {repositories.length} 个仓库</span> : null}
          </span>
        );
      },
    },
    {
      title: "创建时间",
      dataIndex: "createdAt",
      key: "createdAt",
      width: 170,
      render: (value: number) => formatTs(value),
    },
    {
      title: "更新时间",
      dataIndex: "updatedAt",
      key: "updatedAt",
      width: 170,
      render: (value: number) => formatTs(value),
    },
    {
      title: "操作",
      key: "actions",
      width: 160,
      fixed: "right",
      render: (_value, record) => (
        <Space size={0}>
          <Button
            size="small"
            type="link"
            icon={<EyeOutlined />}
            onClick={() => navigate(`/tasks/${encodeURIComponent(record.id)}`)}
          >
            查看
          </Button>
          {(record.status === "draft" || record.status === "cancelled") &&
          (me.user.role === "admin" || record.createdBy === me.user.id) ? (
            <Button
              size="small"
              type="link"
              icon={<EditOutlined />}
              onClick={() => navigate(`/tasks/${encodeURIComponent(record.id)}/edit`)}
            >
              编辑
            </Button>
          ) : null}
        </Space>
      ),
    },
  ];

  return (
    <div className="page-card">
      <div className="page-head">
        <div>
          <h2 className="page-title">任务列表</h2>
          <div className="page-subtitle">
            {me.user.role === "admin" ? "管理员可见当前租户全部任务" : "仅显示由你创建的任务"} · 共 {filtered.length} / {tasks.length} 个
          </div>
        </div>
        <Space wrap>
          <Input.Search
            allowClear
            placeholder="搜索标题 / ID / 仓库 / 创建人"
            style={{ width: 260 }}
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
          />
          <Select
            value={statusFilter}
            style={{ width: 130 }}
            onChange={setStatusFilter}
            options={[
              { value: "all", label: "全部状态" },
              { value: "draft", label: "草稿" },
              { value: "queued", label: "排队中" },
              { value: "running", label: "执行中" },
              { value: "waiting_for_user", label: "等待人工" },
              { value: "aggregating", label: "聚合中" },
              { value: "awaiting_confirmation", label: "待确认" },
              { value: "completed", label: "已完成" },
              { value: "failed", label: "失败" },
              { value: "cancelled", label: "已取消" },
            ]}
          />
          <Button
            icon={<ReloadOutlined />}
            loading={refreshing}
            onClick={() => {
              setRefreshing(true);
              void load(true);
            }}
          >
            刷新
          </Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={() => navigate("/tasks/new")}>
            新建任务
          </Button>
        </Space>
      </div>
      <Table<TaskView>
        rowKey="id"
        size="middle"
        loading={loading}
        columns={columns}
        dataSource={filtered}
        pagination={{ pageSize: 15, showSizeChanger: false, hideOnSinglePage: true }}
        scroll={{ x: 1150 }}
        locale={{ emptyText: "暂无任务，点击「新建任务」开始一次问题定位" }}
      />
    </div>
  );
}
