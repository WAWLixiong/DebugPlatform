import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
} from "antd";
import { PlusOutlined, ReloadOutlined } from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import type { UserView } from "@platform/shared";
import { errorText, formatTs, userApi } from "./api";
import type { PageProps } from "./App";

interface CreateUserForm {
  username: string;
  password: string;
  displayName?: string;
  role: "admin" | "member";
}

interface ChangePasswordForm {
  password: string;
  confirmPassword: string;
}

export function UsersPage({ me }: PageProps) {
  const { message, modal } = AntApp.useApp();
  const [users, setUsers] = useState<UserView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [passwordTarget, setPasswordTarget] = useState<UserView | null>(null);
  const [passwordSaving, setPasswordSaving] = useState(false);
  const [form] = Form.useForm<CreateUserForm>();
  const [passwordForm] = Form.useForm<ChangePasswordForm>();

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const data = await userApi.list();
        setUsers(data.users);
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
  }, [load]);

  const createUser = async () => {
    let values: CreateUserForm;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    setCreating(false);
    setSavingId("create");
    try {
      await userApi.create({
        username: values.username.trim(),
        password: values.password,
        displayName: values.displayName?.trim() || undefined,
        role: values.role,
      });
      message.success("用户已创建");
      form.resetFields();
      await load(true);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setSavingId(null);
    }
  };

  const patchUser = async (user: UserView, body: Record<string, unknown>, successText: string) => {
    setSavingId(user.id);
    try {
      const data = await userApi.update(user.id, body);
      setUsers((prev) => prev.map((item) => (item.id === user.id ? data.user : item)));
      message.success(successText);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setSavingId(null);
    }
  };

  const changeRole = (user: UserView, role: "admin" | "member") => {
    modal.confirm({
      title: `将 ${user.username} 的角色改为 ${role === "admin" ? "管理员" : "成员"}？`,
      content:
        role === "admin"
          ? "管理员可查看租户内全部任务、管理机器/用户/告警/备份与审计日志。"
          : "成员仅可查看和操作自己创建的任务。",
      okText: "确认",
      cancelText: "取消",
      onOk: () => patchUser(user, { role }, "角色已更新"),
    });
  };

  const toggleEnabled = (user: UserView, enabled: boolean) => {
    if (!enabled) {
      modal.confirm({
        title: `禁用用户 ${user.username}？`,
        content: "禁用后该用户无法登录，现有会话将失效。",
        okText: "禁用",
        okButtonProps: { danger: true },
        cancelText: "取消",
        onOk: () => patchUser(user, { enabled: false }, "用户已禁用"),
      });
    } else {
      void patchUser(user, { enabled: true }, "用户已启用");
    }
  };

  const changePassword = async () => {
    if (!passwordTarget) return;
    let values: ChangePasswordForm;
    try {
      values = await passwordForm.validateFields();
    } catch {
      return;
    }
    const target = passwordTarget;
    setPasswordSaving(true);
    try {
      await userApi.update(target.id, { password: values.password });
      message.success(
        target.id === me.user.id
          ? "密码已修改，当前会话保持登录，其他会话已失效"
          : `已重置 ${target.username} 的密码，该用户现有会话已失效`,
      );
      setPasswordTarget(null);
      passwordForm.resetFields();
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setPasswordSaving(false);
    }
  };

  const columns: ColumnsType<UserView> = [
    {
      title: "用户",
      key: "user",
      render: (_value, record) => (
        <Space direction="vertical" size={0}>
          <Space size={6}>
            <Typography.Text strong>{record.displayName || record.username}</Typography.Text>
            {record.id === me.user.id ? <Tag color="blue">当前登录</Tag> : null}
          </Space>
          <span className="muted mono">{record.username}</span>
        </Space>
      ),
    },
    {
      title: "角色",
      key: "role",
      width: 150,
      render: (_value, record) =>
        record.id === me.user.id ? (
          <Tag color={record.role === "admin" ? "blue" : "default"}>{record.role === "admin" ? "管理员" : "成员"}</Tag>
        ) : (
          <Select
            size="small"
            style={{ width: 110 }}
            value={record.role}
            disabled={savingId !== null}
            options={[
              { value: "admin", label: "管理员" },
              { value: "member", label: "成员" },
            ]}
            onChange={(value) => changeRole(record, value as "admin" | "member")}
          />
        ),
    },
    {
      title: "状态",
      key: "enabled",
      width: 110,
      render: (_value, record) => (
        <Switch
          size="small"
          checked={record.enabled}
          disabled={record.id === me.user.id || savingId !== null}
          onChange={(checked) => toggleEnabled(record, checked)}
        />
      ),
    },
    {
      title: "租户",
      dataIndex: "tenantId",
      key: "tenantId",
      width: 180,
      render: (value: string) => <span className="mono">{value}</span>,
    },
    {
      title: "用户 ID",
      dataIndex: "id",
      key: "id",
      width: 220,
      render: (value: string) => <span className="mono">{value}</span>,
    },
    {
      title: "创建时间",
      dataIndex: "createdAt",
      key: "createdAt",
      width: 170,
      render: (value: number) => formatTs(value),
    },
    {
      title: "操作",
      key: "actions",
      width: 120,
      fixed: "right",
      render: (_value, record) => (
        <Button
          type="link"
          size="small"
          disabled={savingId !== null || passwordSaving}
          onClick={() => {
            passwordForm.resetFields();
            setPasswordTarget(record);
          }}
        >
          修改密码
        </Button>
      ),
    },
  ];

  return (
    <div className="page-card">
      <div className="page-head">
        <div>
          <h2 className="page-title">用户管理</h2>
          <div className="page-subtitle">简单账号体系：管理员可创建/禁用用户、调整角色与修改密码；租户内数据隔离</div>
        </div>
        <Space>
          <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
            刷新
          </Button>
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => {
              form.resetFields();
              setCreating(true);
            }}
          >
            新建用户
          </Button>
        </Space>
      </div>
      {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} /> : null}
      <Table<UserView>
        rowKey="id"
        size="middle"
        loading={loading}
        columns={columns}
        dataSource={users}
        pagination={false}
        scroll={{ x: 1080 }}
        locale={{ emptyText: "暂无用户" }}
      />

      <Modal
        open={passwordTarget !== null}
        title={passwordTarget ? `修改密码 · ${passwordTarget.username}` : "修改密码"}
        okText="确认修改"
        cancelText="取消"
        confirmLoading={passwordSaving}
        onOk={() => void changePassword()}
        onCancel={() => {
          if (!passwordSaving) setPasswordTarget(null);
        }}
        destroyOnClose
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message={
            passwordTarget?.id === me.user.id
              ? "修改当前账号密码后，当前会话保持登录，其他设备上的会话将失效。"
              : "修改后该用户现有会话将立即失效，需要使用新密码重新登录。"
          }
        />
        <Form<ChangePasswordForm>
          form={passwordForm}
          layout="vertical"
          style={{ marginTop: 12 }}
        >
          <Form.Item
            name="password"
            label="新密码"
            rules={[
              { required: true, message: "请输入新密码" },
              { min: 8, message: "密码长度需为 8-128 位" },
              { max: 128, message: "密码长度需为 8-128 位" },
            ]}
          >
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Form.Item
            name="confirmPassword"
            label="确认新密码"
            dependencies={["password"]}
            rules={[
              { required: true, message: "请再次输入新密码" },
              ({ getFieldValue }) => ({
                validator(_rule, value) {
                  if (!value || getFieldValue("password") === value) return Promise.resolve();
                  return Promise.reject(new Error("两次输入的密码不一致"));
                },
              }),
            ]}
          >
            <Input.Password autoComplete="new-password" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        open={creating}
        title="新建用户"
        okText="创建"
        cancelText="取消"
        confirmLoading={savingId === "create"}
        onOk={() => void createUser()}
        onCancel={() => setCreating(false)}
        destroyOnClose
      >
        <Form<CreateUserForm>
          form={form}
          layout="vertical"
          style={{ marginTop: 12 }}
          initialValues={{ role: "member" }}
        >
          <Form.Item
            name="username"
            label="用户名"
            rules={[
              { required: true, message: "请输入用户名" },
              { pattern: /^[A-Za-z0-9_.-]{3,32}$/, message: "3-32 位字母、数字、下划线、点或短横线" },
            ]}
          >
            <Input autoComplete="off" />
          </Form.Item>
          <Form.Item name="displayName" label="显示名称（可选）">
            <Input maxLength={64} />
          </Form.Item>
          <Form.Item
            name="password"
            label="初始密码"
            rules={[
              { required: true, message: "请输入初始密码" },
              { min: 8, message: "密码长度需为 8-128 位" },
              { max: 128, message: "密码长度需为 8-128 位" },
            ]}
          >
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Form.Item name="role" label="角色" rules={[{ required: true }]}>
            <Select
              options={[
                { value: "member", label: "成员（仅自己的任务）" },
                { value: "admin", label: "管理员（租户全部权限）" },
              ]}
            />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
