import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Form,
  Input,
  InputNumber,
  Modal,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import { EditOutlined, ReloadOutlined, SyncOutlined } from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import type { MachineView } from "@platform/shared";
import { errorText, formatTs, machineApi } from "./api";
import { MachineStatusTag } from "./ui";
import type { PageProps } from "./App";

interface MachineFormValues {
  displayName: string;
  maxConcurrent: number;
  enabled: boolean;
  status: "online" | "offline" | "maintenance";
  agentTypes: string[];
}

export function MachinesPage({ me }: PageProps) {
  const { message } = AntApp.useApp();
  const [machines, setMachines] = useState<MachineView[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<MachineView | null>(null);
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm<MachineFormValues>();
  const isAdmin = me.user.role === "admin";

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const data = await machineApi.list();
        setMachines(data.machines);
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

  const refreshAll = async () => {
    setRefreshingAll(true);
    try {
      const data = await machineApi.refreshAll();
      setMachines(data.machines);
      message.success("已刷新全部机器能力");
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setRefreshingAll(false);
    }
  };

  const refreshOne = async (machine: MachineView) => {
    setRefreshingId(machine.id);
    try {
      const data = await machineApi.refresh(machine.id);
      setMachines((prev) => prev.map((item) => (item.id === machine.id ? data.machine : item)));
      message.success(`已刷新 ${machine.displayName}`);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setRefreshingId(null);
    }
  };

  const openEdit = (machine: MachineView) => {
    setEditing(machine);
    form.setFieldsValue({
      displayName: machine.displayName,
      maxConcurrent: machine.maxConcurrent,
      enabled: machine.enabled,
      status: machine.status,
      agentTypes: machine.agentTypes,
    });
  };

  const saveEdit = async () => {
    if (!editing) return;
    let values: MachineFormValues;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    setSaving(true);
    try {
      const data = await machineApi.patch(editing.id, {
        displayName: values.displayName,
        maxConcurrent: values.maxConcurrent,
        enabled: values.enabled,
        status: values.status,
        agentTypes: values.agentTypes,
      });
      setMachines((prev) => prev.map((item) => (item.id === editing.id ? data.machine : item)));
      message.success("机器配置已保存");
      setEditing(null);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const columns: ColumnsType<MachineView> = [
    {
      title: "机器",
      key: "name",
      render: (_value, record) => (
        <Space direction="vertical" size={0}>
          <Typography.Text strong>{record.displayName}</Typography.Text>
          <span className="muted mono">
            {record.hcName ?? "local"} · {record.host ?? "-"}
          </span>
        </Space>
      ),
    },
    {
      title: "状态",
      key: "status",
      width: 110,
      render: (_value, record) => (
        <Space direction="vertical" size={2}>
          <MachineStatusTag status={record.status} />
          <span className="muted" style={{ fontSize: 12 }}>
            HC: {record.hcState || "-"}
          </span>
        </Space>
      ),
    },
    {
      title: "系统 / 架构",
      key: "os",
      width: 150,
      render: (_value, record) => (
        <Space direction="vertical" size={0}>
          <span>{record.capabilities.os ?? "-"}</span>
          <span className="muted mono">{record.capabilities.arch ?? "-"}</span>
        </Space>
      ),
    },
    {
      title: "Agent 能力",
      key: "agents",
      width: 220,
      render: (_value, record) => (
        <Space wrap size={4}>
          {record.agentTypes.length === 0 ? (
            <span className="muted">无可用 Agent</span>
          ) : (
            record.agentTypes.map((type) => (
              <Tag key={type} color={type === "shell" ? "default" : "blue"}>
                {type}
              </Tag>
            ))
          )}
        </Space>
      ),
    },
    {
      title: "运行时",
      key: "runtime",
      width: 210,
      render: (_value, record) => {
        const caps = record.capabilities;
        return (
          <Space direction="vertical" size={0} style={{ fontSize: 12 }}>
            <span className="muted mono">node: {caps.node ?? "无"}</span>
            <span className="muted mono">git: {caps.git ?? "无"}</span>
            <span className="muted mono">sh: {caps.shell ?? "无"}</span>
          </Space>
        );
      },
    },
    {
      title: "并发",
      key: "concurrency",
      width: 90,
      render: (_value, record) => (
        <span>
          {record.activeCount} / {record.maxConcurrent}
        </span>
      ),
    },
    {
      title: "最近健康检查",
      key: "health",
      width: 190,
      render: (_value, record) => (
        <Space direction="vertical" size={0}>
          <span style={{ fontSize: 12 }}>{formatTs(record.lastHealthAt)}</span>
          {record.healthError ? (
            <Tooltip title={record.healthError}>
              <Typography.Text type="danger" style={{ fontSize: 12 }} ellipsis>
                {record.healthError}
              </Typography.Text>
            </Tooltip>
          ) : (
            <span className="muted" style={{ fontSize: 12 }}>
              HC 版本 {record.hcVersion ?? "-"}
            </span>
          )}
        </Space>
      ),
    },
    {
      title: "启用",
      key: "enabled",
      width: 80,
      render: (_value, record) => (record.enabled ? <Tag color="success">启用</Tag> : <Tag>停用</Tag>),
    },
    ...(isAdmin
      ? [
          {
            title: "操作",
            key: "actions",
            width: 160,
            fixed: "right" as const,
            render: (_value: unknown, record: MachineView) => (
              <Space size={4}>
                <Button
                  size="small"
                  icon={<SyncOutlined />}
                  loading={refreshingId === record.id}
                  onClick={() => void refreshOne(record)}
                >
                  刷新
                </Button>
                <Button size="small" icon={<EditOutlined />} onClick={() => openEdit(record)}>
                  编辑
                </Button>
              </Space>
            ),
          },
        ]
      : []),
  ];

  return (
    <div className="page-card">
      <div className="page-head">
        <div>
          <h2 className="page-title">机器与能力</h2>
          <div className="page-subtitle">
            机器列表来自 herdr-core 的 machine 视图，能力通过远程探测得到；调度时按 Agent 能力与并发上限分配
          </div>
        </div>
        <Space>
          <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
            刷新列表
          </Button>
          {isAdmin ? (
            <Button type="primary" loading={refreshingAll} onClick={() => void refreshAll()}>
              探测全部机器
            </Button>
          ) : null}
        </Space>
      </div>
      {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} /> : null}
      {!isAdmin ? (
        <Alert type="info" showIcon message="机器管理（探测、启停、并发与 Agent 能力配置）仅管理员可操作。" style={{ marginBottom: 12 }} />
      ) : null}
      <Table<MachineView>
        rowKey="id"
        size="middle"
        loading={loading}
        columns={columns}
        dataSource={machines}
        pagination={false}
        scroll={{ x: 1200 }}
        locale={{ emptyText: "暂无机器，请确认 herdr-core 已启动并已连接远程机器" }}
      />

      <Modal
        open={editing !== null}
        title={editing ? `编辑机器 · ${editing.displayName}` : "编辑机器"}
        okText="保存"
        cancelText="取消"
        confirmLoading={saving}
        onOk={() => void saveEdit()}
        onCancel={() => setEditing(null)}
        destroyOnClose
      >
        <Form<MachineFormValues> form={form} layout="vertical" style={{ marginTop: 12 }}>
          <Form.Item name="displayName" label="显示名称" rules={[{ required: true, message: "请输入显示名称" }]}>
            <Input maxLength={80} />
          </Form.Item>
          <Form.Item name="maxConcurrent" label="最大并发执行数" rules={[{ required: true, message: "请输入并发上限" }]}>
            <InputNumber min={1} max={64} style={{ width: "100%" }} />
          </Form.Item>
          <Form.Item name="status" label="调度状态" tooltip="maintenance 表示维护中，不再接收新的执行">
            <Select
              options={[
                { value: "online", label: "在线（可调度）" },
                { value: "maintenance", label: "维护中（暂停调度）" },
                { value: "offline", label: "离线" },
              ]}
            />
          </Form.Item>
          <Form.Item name="agentTypes" label="Agent 类型" tooltip="允许在该机器上运行的 Agent 类型">
            <Select mode="tags" placeholder="opencode / claude / shell" tokenSeparators={[",", " "]} />
          </Form.Item>
          <Form.Item name="enabled" label="启用" valuePropName="checked">
            <Switch />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
