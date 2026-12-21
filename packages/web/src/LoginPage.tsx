import { useEffect, useState } from "react";
import { Alert, Button, Form, Input, Tabs } from "antd";
import { LockOutlined, UserOutlined } from "@ant-design/icons";
import { authApi, errorText } from "./api";

interface LoginPageProps {
  onLoggedIn: () => Promise<void> | void;
}

interface LoginForm {
  username: string;
  password: string;
  displayName?: string;
  confirmPassword?: string;
}

const USERNAME_PATTERN = /^[A-Za-z0-9_.-]{3,32}$/;

export function LoginPage({ onLoggedIn }: LoginPageProps) {
  const [tab, setTab] = useState<"login" | "register">("login");
  const [allowRegistration, setAllowRegistration] = useState(false);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form] = Form.useForm<LoginForm>();

  useEffect(() => {
    let cancelled = false;
    authApi
      .publicConfig()
      .then((cfg) => {
        if (!cancelled) setAllowRegistration(Boolean(cfg.allowRegistration));
      })
      .catch(() => {
        if (!cancelled) setAllowRegistration(false);
      })
      .finally(() => {
        if (!cancelled) setConfigLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const activeTab = allowRegistration ? tab : "login";

  const changeTab = (key: string) => {
    setTab(key as "login" | "register");
    setError(null);
    form.resetFields();
  };

  const submit = async (values: LoginForm) => {
    setLoading(true);
    setError(null);
    try {
      if (activeTab === "login") {
        await authApi.login(values.username.trim(), values.password);
      } else {
        await authApi.register(values.username.trim(), values.password, values.displayName?.trim() || undefined);
      }
      await onLoggedIn();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  };

  const tabItems = [{ key: "login", label: "登录" }];
  if (allowRegistration) tabItems.push({ key: "register", label: "注册账号" });

  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="login-brand">
          <span className="app-logo-badge" style={{ width: 40, height: 40, fontSize: 16 }}>
            AI
          </span>
          <div>
            <h1>AI 问题定位平台</h1>
            <p>基于 herdr-core 的分布式问题定位与证据聚合</p>
          </div>
        </div>
        <Tabs activeKey={activeTab} onChange={changeTab} items={tabItems} />
        {error ? <Alert type="error" message={error} showIcon style={{ marginBottom: 14 }} /> : null}
        <Form<LoginForm>
          key={activeTab}
          form={form}
          layout="vertical"
          onFinish={(values) => void submit(values)}
          requiredMark={false}
        >
          <Form.Item
            name="username"
            label="用户名"
            rules={[
              { required: true, message: "请输入用户名" },
              ...(activeTab === "register"
                ? [{ pattern: USERNAME_PATTERN, message: "3-32 位字母、数字、下划线、点或短横线" }]
                : []),
            ]}
          >
            <Input
              prefix={<UserOutlined />}
              placeholder={activeTab === "register" ? "3-32 位字母、数字、下划线、点或短横线" : "例如 admin"}
              autoComplete="username"
              maxLength={activeTab === "register" ? 32 : undefined}
              size="large"
            />
          </Form.Item>
          {activeTab === "register" ? (
            <Form.Item
              name="displayName"
              label="显示名称（可选）"
              rules={[{ max: 64, message: "显示名称不能超过 64 个字符" }]}
            >
              <Input placeholder="例如 张三" maxLength={64} showCount size="large" />
            </Form.Item>
          ) : null}
          <Form.Item
            name="password"
            label="密码"
            rules={[
              { required: true, message: "请输入密码" },
              ...(activeTab === "register"
                ? [
                    { min: 8, message: "密码长度需为 8-128 位" },
                    { max: 128, message: "密码长度需为 8-128 位" },
                  ]
                : []),
            ]}
          >
            <Input.Password
              prefix={<LockOutlined />}
              placeholder={activeTab === "register" ? "8-128 位密码" : "密码"}
              autoComplete={activeTab === "login" ? "current-password" : "new-password"}
              maxLength={activeTab === "register" ? 128 : undefined}
              size="large"
            />
          </Form.Item>
          {activeTab === "register" ? (
            <Form.Item
              name="confirmPassword"
              label="确认密码"
              dependencies={["password"]}
              rules={[
                { required: true, message: "请再次输入密码" },
                ({ getFieldValue }) => ({
                  validator(_rule, value) {
                    if (!value || getFieldValue("password") === value) return Promise.resolve();
                    return Promise.reject(new Error("两次输入的密码不一致"));
                  },
                }),
              ]}
            >
              <Input.Password
                prefix={<LockOutlined />}
                placeholder="再次输入密码"
                autoComplete="new-password"
                maxLength={128}
                size="large"
              />
            </Form.Item>
          ) : null}
          <Button type="primary" htmlType="submit" block size="large" loading={loading}>
            {activeTab === "login" ? "登录" : "注册并登录"}
          </Button>
        </Form>
        {configLoaded && !allowRegistration ? (
          <p className="muted" style={{ fontSize: 12, marginTop: 14, textAlign: "center" }}>
            当前未开放自助注册，请联系管理员创建账号。
          </p>
        ) : null}
        <p className="muted" style={{ fontSize: 12, marginTop: 14, textAlign: "center" }}>
          首次启动默认管理员账号 admin / admin123，请在「用户管理」页面及时修改。
        </p>
      </div>
    </div>
  );
}
