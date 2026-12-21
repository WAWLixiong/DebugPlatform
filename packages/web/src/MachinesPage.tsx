import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Radio,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import { DeleteOutlined, EditOutlined, PlusOutlined, ReloadOutlined, SyncOutlined } from "@ant-design/icons";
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

interface CreateMachineFormValues {
  name?: string;
  target?: string;
  via?: string;
  session?: string;
  temporary?: boolean;
}

const sshCodeStyle = {
  margin: "4px 0 8px",
  padding: "6px 8px",
  borderRadius: 4,
  background: "rgba(0, 0, 0, 0.04)",
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  fontSize: 12,
  lineHeight: 1.5,
  whiteSpace: "pre-wrap" as const,
  wordBreak: "break-all" as const,
};

export function MachinesPage({ me }: PageProps) {
  const { message } = AntApp.useApp();
  const [machines, setMachines] = useState<MachineView[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<MachineView | null>(null);
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createMode, setCreateMode] = useState<"ssh" | "via">("ssh");
  const [createSaving, setCreateSaving] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [form] = Form.useForm<MachineFormValues>();
  const [createForm] = Form.useForm<CreateMachineFormValues>();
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

  const openCreate = () => {
    setCreateMode("ssh");
    createForm.resetFields();
    createForm.setFieldsValue({ name: "", target: "", via: "", session: "", temporary: false });
    setCreating(true);
  };

  const saveCreate = async () => {
    let values: CreateMachineFormValues;
    try {
      values = await createForm.validateFields();
    } catch {
      return;
    }
    setCreateSaving(true);
    try {
      const name = values.name?.trim();
      const session = values.session?.trim();
      const payload: Record<string, unknown> = { temporary: Boolean(values.temporary) };
      if (name) payload.name = name;
      if (session) payload.session = session;
      if (createMode === "via") payload.via = values.via?.trim();
      else payload.target = values.target?.trim();
      const data = await machineApi.create(payload);
      setMachines((prev) => {
        const exists = prev.some((item) => item.id === data.machine.id);
        return exists
          ? prev.map((item) => (item.id === data.machine.id ? data.machine : item))
          : [...prev, data.machine];
      });
      if (data.machine.healthError) {
        message.warning(`已添加机器 ${data.machine.displayName}，但${data.machine.healthError}`);
      } else {
        message.success(`已添加机器 ${data.machine.displayName}`);
      }
      setCreating(false);
      createForm.resetFields();
      void load(true);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setCreateSaving(false);
    }
  };

  const removeMachine = async (machine: MachineView) => {
    setRemovingId(machine.id);
    try {
      await machineApi.remove(machine.id);
      setMachines((prev) => prev.filter((item) => item.id !== machine.id));
      message.success(`已移除机器 ${machine.displayName}`);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setRemovingId(null);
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
      width: 190,
      render: (_value, record) => (
        <div style={{ minWidth: 0 }}>
          <Tooltip title={record.displayName}>
            <Typography.Text strong style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {record.displayName}
            </Typography.Text>
          </Tooltip>
          <Tooltip title={`${record.hcName ?? "local"} · ${record.host ?? "-"}`}>
            <span
              className="muted mono"
              style={{ display: "block", fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            >
              {record.hcName ?? "local"} · {record.host ?? "-"}
            </span>
          </Tooltip>
        </div>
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
      width: 240,
      render: (_value, record) => {
        const caps = record.capabilities;
        const runtimeLines = [
          { label: "node", value: caps.node ?? "无" },
          { label: "git", value: caps.git ?? "无" },
          { label: "sh", value: caps.shell ?? "无" },
        ];
        return (
          <div style={{ fontSize: 12, minWidth: 0 }}>
            {runtimeLines.map((line) => {
              const text = `${line.label}: ${line.value}`;
              return (
                <Tooltip key={line.label} title={text}>
                  <div
                    className="muted mono"
                    style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "100%" }}
                  >
                    {text}
                  </div>
                </Tooltip>
              );
            })}
          </div>
        );
      },
    },
    {
      title: "并发",
      key: "concurrency",
      width: 90,
      render: (_value, record) => (
        <span style={{ whiteSpace: "nowrap" }}>
          {record.activeCount} / {record.maxConcurrent}
        </span>
      ),
    },
    {
      title: "最近健康检查",
      key: "health",
      width: 190,
      render: (_value, record) => (
        <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
          <span style={{ fontSize: 12, whiteSpace: "nowrap" }}>{formatTs(record.lastHealthAt)}</span>
          {record.healthError ? (
            <Tooltip title={record.healthError}>
              <span
                style={{
                  display: "block",
                  fontSize: 12,
                  color: "#dc2626",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  maxWidth: "100%",
                }}
              >
                {record.healthError}
              </span>
            </Tooltip>
          ) : (
            <Tooltip title={`HC 版本 ${record.hcVersion ?? "-"}`}>
              <span
                className="muted"
                style={{
                  display: "block",
                  fontSize: 12,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  maxWidth: "100%",
                }}
              >
                HC 版本 {record.hcVersion ?? "-"}
              </span>
            </Tooltip>
          )}
        </div>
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
            width: 230,
            fixed: "right" as const,
            render: (_value: unknown, record: MachineView) => {
              const removeDisabled = record.hcName === null || record.activeCount > 0;
              const removeTip =
                record.hcName === null
                  ? "本机机器不能移除"
                  : record.activeCount > 0
                    ? "仍有活跃执行，暂不能移除"
                    : "从 HC 与平台移除该机器";
              return (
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
                  <Tooltip title={removeTip}>
                    <span>
                      <Popconfirm
                        title={`移除机器 ${record.displayName}？`}
                        description="仅从 HC 与平台移除记录，远端终端不会被终止。"
                        okText="移除"
                        cancelText="取消"
                        okButtonProps={{ danger: true }}
                        disabled={removeDisabled}
                        onConfirm={() => void removeMachine(record)}
                      >
                        <Button
                          size="small"
                          danger
                          icon={<DeleteOutlined />}
                          loading={removingId === record.id}
                          disabled={removeDisabled}
                        >
                          移除
                        </Button>
                      </Popconfirm>
                    </span>
                  </Tooltip>
                </Space>
              );
            },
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
          {isAdmin ? (
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              添加机器
            </Button>
          ) : null}
          <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
            刷新列表
          </Button>
          {isAdmin ? (
            <Button loading={refreshingAll} onClick={() => void refreshAll()}>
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
        tableLayout="fixed"
        scroll={{ x: 1500 }}
        locale={{ emptyText: "暂无机器，请确认 herdr-core 已启动并已连接远程机器" }}
      />

      <Modal
        open={creating}
        title="添加机器"
        okText="添加"
        cancelText="取消"
        confirmLoading={createSaving}
        onOk={() => void saveCreate()}
        onCancel={() => setCreating(false)}
        destroyOnClose
        width={560}
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="通过 herdr-core 添加远端机器：SSH 模式填写 ssh 目标；自定义命令（via）模式需填写名称，例如 WSL。"
        />
        <Form<CreateMachineFormValues>
          form={createForm}
          layout="vertical"
          initialValues={{ temporary: false }}
        >
          <Form.Item label="连接方式">
            <Radio.Group
              value={createMode}
              onChange={(event) => setCreateMode(event.target.value as "ssh" | "via")}
              optionType="button"
              buttonStyle="solid"
              options={[
                { label: "SSH 目标", value: "ssh" },
                { label: "自定义命令（via）", value: "via" },
              ]}
            />
          </Form.Item>
          <Form.Item
            name="name"
            label="机器名称"
            tooltip={createMode === "via" ? "使用自定义命令时必填" : "留空则使用目标主机名"}
            rules={[
              { required: createMode === "via", message: "使用自定义命令时必须填写机器名称" },
              { max: 64, message: "机器名称不能超过 64 个字符" },
            ]}
          >
            <Input maxLength={64} placeholder="例如 wsl、vps、build-01" allowClear />
          </Form.Item>
          {createMode === "ssh" ? (
            <>
              <Alert
                type="info"
                showIcon
                style={{ marginBottom: 12 }}
                message="如何放置 SSH 公钥"
                description={
                  <div style={{ fontSize: 12, lineHeight: 1.6 }}>
                    <div>
                      平台通过运行 HC 的中心服务器以非交互方式 SSH 连接目标机器，无法输入登录密码。请先在中心服务器准备 SSH 公钥，并把公钥放到目标机器：
                    </div>
                    <div style={{ marginTop: 6 }}>1. 在中心服务器生成（已有可跳过）并查看公钥：</div>
                    <pre style={sshCodeStyle}>{"ssh-keygen -t ed25519\ncat ~/.ssh/id_ed25519.pub"}</pre>
                    <div>
                      2. 将公钥追加到目标机器的 <code>~/.ssh/authorized_keys</code>：
                    </div>
                    <pre style={sshCodeStyle}>ssh-copy-id -i ~/.ssh/id_ed25519.pub user@目标主机</pre>
                    <div>或手动追加：</div>
                    <pre style={sshCodeStyle}>
                      {"cat ~/.ssh/id_ed25519.pub | ssh user@目标主机 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys'"}
                    </pre>
                    <div>3. 验证免密登录通过后，在下方填写目标：</div>
                    <pre style={sshCodeStyle}>ssh -o BatchMode=yes user@目标主机 true</pre>
                    <div className="muted">
                      如使用其他密钥文件名（例如 id_rsa.pub），请相应替换命令中的文件名。
                    </div>
                  </div>
                }
              />
              <Form.Item
                name="target"
                label="SSH 目标"
                rules={[{ required: true, whitespace: true, message: "请输入 SSH 目标" }]}
                extra="支持 user@host、user@host:port，或 ~/.ssh/config 中的 Host"
              >
                <Input placeholder="例如 root@10.0.0.7:22" allowClear />
              </Form.Item>
            </>
          ) : (
            <Form.Item
              name="via"
              label="连接命令"
              rules={[{ required: true, whitespace: true, message: "请输入自定义连接命令" }]}
              extra="命令需双向透传字节且不交互，远程 shell 行会作为最后一个参数追加；例如 wsl.exe -d Ubuntu -e sh -c"
            >
              <Input placeholder="wsl.exe -d Ubuntu -e sh -c" allowClear />
            </Form.Item>
          )}
          <Form.Item
            name="session"
            label="HC Session（可选）"
            rules={[{ max: 128, message: "HC session 不能超过 128 个字符" }]}
          >
            <Input maxLength={128} placeholder="留空使用目标机器的默认 HC session" allowClear />
          </Form.Item>
          <Form.Item
            name="temporary"
            label="临时机器"
            valuePropName="checked"
            tooltip="标记为 short-lived sandbox，便于与长期机器区分"
          >
            <Switch />
          </Form.Item>
        </Form>
      </Modal>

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
