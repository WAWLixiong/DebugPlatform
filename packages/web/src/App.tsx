import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Button, Layout, Menu, Space, Spin, Tag, Typography, App as AntApp } from "antd";
import {
  AuditOutlined,
  ControlOutlined,
  DesktopOutlined,
  FileSearchOutlined,
  LockOutlined,
  LogoutOutlined,
  SettingOutlined,
  TeamOutlined,
} from "@ant-design/icons";
import { authApi, errorText, type MeResponse } from "./api";
import { navigate, useHashPath } from "./nav";
import { LoginPage } from "./LoginPage";
import { TaskListPage } from "./TaskListPage";
import { TaskCreatePage } from "./TaskCreatePage";
import { TaskDetailPage } from "./TaskDetailPage";
import { MachinesPage } from "./MachinesPage";
import { OpsPage } from "./OpsPage";
import { AuditPage } from "./AuditPage";
import { UsersPage } from "./UsersPage";
import { ConfigPage } from "./ConfigPage";
import { ChangePasswordModal } from "./ChangePasswordModal";

const { Sider, Header, Content } = Layout;

export interface PageProps {
  me: MeResponse;
  refreshMe: () => Promise<void>;
}

export interface TaskDetailPageProps extends PageProps {
  taskId: string;
}

function AdminOnly({ children }: { children: React.ReactNode }) {
  return (
    <div className="page-card">
      <Alert type="warning" showIcon message="无权访问" description="该页面仅管理员可用。" />
    </div>
  );
}

export function App() {
  const { message } = AntApp.useApp();
  const path = useHashPath();
  const [me, setMe] = useState<MeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [collapsed, setCollapsed] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);

  const refreshMe = useCallback(async () => {
    try {
      const data = await authApi.me();
      setMe(data);
    } catch {
      setMe(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshMe();
  }, [refreshMe]);

  useEffect(() => {
    const onUnauthorized = () => setMe(null);
    window.addEventListener("platform:unauthorized", onUnauthorized);
    return () => window.removeEventListener("platform:unauthorized", onUnauthorized);
  }, []);

  const isAdmin = me?.user.role === "admin";

  const selectedKey = useMemo(() => {
    if (path.startsWith("/tasks")) return "tasks";
    if (path.startsWith("/machines")) return "machines";
    if (path.startsWith("/ops")) return "ops";
    if (path.startsWith("/config")) return "config";
    if (path.startsWith("/users")) return "users";
    if (path.startsWith("/audit")) return "audit";
    return "tasks";
  }, [path]);

  const logout = async () => {
    try {
      await authApi.logout();
    } catch (err) {
      message.warning(errorText(err));
    }
    setMe(null);
    navigate("/tasks");
  };

  if (loading) {
    return (
      <div style={{ height: "100vh", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <Spin size="large" tip="正在加载平台信息..." />
      </div>
    );
  }

  if (!me) {
    return <LoginPage onLoggedIn={refreshMe} />;
  }

  const menuItems = [
    { key: "tasks", icon: <FileSearchOutlined />, label: "任务" },
    { key: "machines", icon: <DesktopOutlined />, label: "机器" },
    ...(isAdmin
      ? [
          { key: "config", icon: <ControlOutlined />, label: "仓库与用户配置" },
          { key: "ops", icon: <SettingOutlined />, label: "运维监控" },
          { key: "users", icon: <TeamOutlined />, label: "用户管理" },
          { key: "audit", icon: <AuditOutlined />, label: "审计日志" },
        ]
      : []),
  ];

  let page: React.ReactNode;
  const cleanPath = path.split("?")[0] ?? path;
  if (cleanPath === "/tasks/new") {
    page = <TaskCreatePage me={me} refreshMe={refreshMe} />;
  } else if (cleanPath.startsWith("/tasks/") && cleanPath.endsWith("/edit")) {
    const editId = decodeURIComponent(cleanPath.slice("/tasks/".length, -"/edit".length));
    page = <TaskCreatePage key={`edit-${editId}`} me={me} refreshMe={refreshMe} taskId={editId} />;
  } else if (path.startsWith("/tasks/")) {
    const taskId = decodeURIComponent(path.slice("/tasks/".length).split("?")[0] ?? "");
    page = <TaskDetailPage key={taskId} me={me} refreshMe={refreshMe} taskId={taskId} />;
  } else if (path === "/tasks") {
    page = <TaskListPage me={me} refreshMe={refreshMe} />;
  } else if (path === "/machines") {
    page = <MachinesPage me={me} refreshMe={refreshMe} />;
  } else if (path === "/config") {
    page = isAdmin ? <ConfigPage me={me} refreshMe={refreshMe} /> : <AdminOnly>{null}</AdminOnly>;
  } else if (path === "/ops") {
    page = isAdmin ? <OpsPage me={me} refreshMe={refreshMe} /> : <AdminOnly>{null}</AdminOnly>;
  } else if (path === "/users") {
    page = isAdmin ? <UsersPage me={me} refreshMe={refreshMe} /> : <AdminOnly>{null}</AdminOnly>;
  } else if (path === "/audit") {
    page = isAdmin ? <AuditPage me={me} refreshMe={refreshMe} /> : <AdminOnly>{null}</AdminOnly>;
  } else {
    page = (
      <div className="page-card">
        <Alert type="warning" showIcon message="页面不存在" description={`未找到路径 ${path}`} />
      </div>
    );
  }

  return (
    <Layout className="app-shell" style={{ minHeight: "100vh" }}>
      <Sider
        width={208}
        collapsible
        collapsed={collapsed}
        onCollapse={setCollapsed}
        theme="dark"
        style={{ background: "#0f172a" }}
      >
        <div className="app-logo">
          <span className="app-logo-badge">AI</span>
          {!collapsed ? <span>问题定位平台</span> : null}
        </div>
        <Menu
          theme="dark"
          mode="inline"
          selectedKeys={[selectedKey]}
          items={menuItems}
          style={{ background: "#0f172a", borderInlineEnd: "none" }}
          onClick={({ key }) => navigate(`/${key}`)}
        />
        <div className="app-sider-footer">
          {!collapsed ? (
            <>
              <div>herdr-core {me.config.hcExpectedVersion}</div>
              <div>v{me.config.version}</div>
            </>
          ) : null}
        </div>
      </Sider>
      <Layout>
        <Header className="app-header">
          <Space size={12}>
            <Typography.Text strong style={{ fontSize: 15 }}>
              {selectedKey === "tasks"
                ? path === "/tasks/new"
                  ? "新建定位任务"
                  : cleanPath.startsWith("/tasks/") && cleanPath.endsWith("/edit")
                    ? "编辑任务"
                    : path.startsWith("/tasks/")
                      ? "任务详情"
                      : "任务列表"
                : selectedKey === "machines"
                  ? "机器与能力"
                  : selectedKey === "config"
                    ? "仓库与用户配置"
                    : selectedKey === "ops"
                      ? "运维监控"
                      : selectedKey === "users"
                        ? "用户管理"
                        : "审计日志"}
            </Typography.Text>
          </Space>
          <Space size={10}>
            <Tag color={isAdmin ? "blue" : "default"}>{isAdmin ? "管理员" : "成员"}</Tag>
            <span style={{ fontSize: 13 }}>
              {me.user.displayName || me.user.username}
              <span className="muted">（{me.user.username}）</span>
            </span>
            <Button size="small" icon={<LockOutlined />} onClick={() => setChangingPassword(true)}>
              修改密码
            </Button>
            <Button size="small" icon={<LogoutOutlined />} onClick={() => void logout()}>
              退出
            </Button>
          </Space>
        </Header>
        <Content className="app-content">{page}</Content>
      </Layout>
      <ChangePasswordModal open={changingPassword} onClose={() => setChangingPassword(false)} />
    </Layout>
  );
}
