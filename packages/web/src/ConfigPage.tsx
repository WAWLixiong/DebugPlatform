import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Input,
  Select,
  Space,
  Spin,
  Tag,
  Typography,
} from "antd";
import { DeleteOutlined, PlusOutlined, ReloadOutlined, SaveOutlined } from "@ant-design/icons";
import {
  adminConfigApi,
  errorText,
  type AdminConfig,
  type AdminConfigSaveResult,
  type DefaultUserSaveInput,
  type RepositoryOption,
} from "./api";
import type { PageProps } from "./App";

interface RepoRow {
  key: string;
  url: string;
  branches: string[];
}

interface DefaultUserRow {
  key: string;
  username: string;
  password: string;
  displayName: string;
  role: "admin" | "member";
  existing: boolean;
}

let rowKeySeq = 0;
function nextRowKey(): string {
  rowKeySeq += 1;
  return `row-${Date.now()}-${rowKeySeq}`;
}

function toRepoRows(config: AdminConfig): RepoRow[] {
  return config.repositoryOptions.map((item) => ({
    key: nextRowKey(),
    url: item.url,
    branches: [...item.branches],
  }));
}

function toUserRows(config: AdminConfig): DefaultUserRow[] {
  return config.defaultUsers.map((item) => ({
    key: nextRowKey(),
    username: item.username,
    password: "",
    displayName: item.displayName ?? "",
    role: item.role,
    existing: true,
  }));
}

export function ConfigPage({ refreshMe }: PageProps) {
  const { message } = AntApp.useApp();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [repoRows, setRepoRows] = useState<RepoRow[]>([]);
  const [userRows, setUserRows] = useState<DefaultUserRow[]>([]);
  const [seedResult, setSeedResult] = useState<AdminConfigSaveResult["seed"] | null>(null);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const data = await adminConfigApi.get();
        setRepoRows(toRepoRows(data.config));
        setUserRows(toUserRows(data.config));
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

  const updateRepo = (key: string, patch: Partial<RepoRow>) => {
    setRepoRows((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };

  const updateUser = (key: string, patch: Partial<DefaultUserRow>) => {
    setUserRows((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };

  const save = async () => {
    const repositories: RepositoryOption[] = [];
    const seenUrls = new Set<string>();
    for (let index = 0; index < repoRows.length; index += 1) {
      const row = repoRows[index]!;
      const url = row.url.trim();
      const branches = Array.from(new Set(row.branches.map((branch) => branch.trim()).filter(Boolean)));
      if (!url) {
        if (branches.length > 0) {
          message.error(`第 ${index + 1} 个仓库缺少地址，请填写或移除该行`);
          return;
        }
        continue;
      }
      if (seenUrls.has(url)) {
        message.error(`仓库地址重复：${url}`);
        return;
      }
      seenUrls.add(url);
      repositories.push({ url, branches });
    }

    const defaultUsers: DefaultUserSaveInput[] = [];
    const seenUsernames = new Set<string>();
    for (let index = 0; index < userRows.length; index += 1) {
      const row = userRows[index]!;
      const username = row.username.trim();
      if (!username) {
        message.error(`请填写第 ${index + 1} 个默认用户的用户名，或移除该行`);
        return;
      }
      if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) {
        message.error(`默认用户名 ${username} 需为 3-32 位字母、数字、下划线、点或连字符`);
        return;
      }
      if (seenUsernames.has(username)) {
        message.error(`默认用户名重复：${username}`);
        return;
      }
      seenUsernames.add(username);
      const password = row.password;
      if (!password && !row.existing) {
        message.error(`默认用户 ${username} 需要填写初始密码`);
        return;
      }
      if (password && (password.length < 8 || password.length > 128)) {
        message.error(`默认用户 ${username} 的密码长度需为 8-128 位`);
        return;
      }
      const displayName = row.displayName.trim();
      if (displayName.length > 64) {
        message.error(`默认用户 ${username} 的显示名称不能超过 64 个字符`);
        return;
      }
      defaultUsers.push({
        username,
        ...(password ? { password } : {}),
        ...(displayName ? { displayName } : {}),
        role: row.role,
      });
    }

    setSaving(true);
    setError(null);
    try {
      const result = await adminConfigApi.update({
        repositoryOptions: repositories,
        defaultUsers,
      });
      setSeedResult(result.seed);
      setRepoRows(toRepoRows(result.config));
      setUserRows(toUserRows(result.config));
      await refreshMe();
      message.success(
        result.seed.created.length > 0
          ? `配置已保存并立即生效，已创建默认账号：${result.seed.created.join("、")}`
          : "配置已保存并立即生效",
      );
    } catch (err) {
      const text = errorText(err);
      setError(text);
      message.error(text);
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="page-card" style={{ textAlign: "center", padding: 60 }}>
        <Spin size="large" tip="正在加载仓库与用户配置..." />
      </div>
    );
  }

  return (
    <div className="page-card">
      <div className="page-head">
        <div>
          <h2 className="page-title">仓库与用户配置</h2>
          <div className="page-subtitle">
            管理供任务页选择的代码仓库，以及默认用户；保存后立即更新内存配置、写回配置文件并尝试创建尚不存在的默认账号
          </div>
        </div>
        <Space>
          <Button icon={<ReloadOutlined />} disabled={saving} onClick={() => void load()}>
            刷新
          </Button>
          <Button type="primary" icon={<SaveOutlined />} loading={saving} onClick={() => void save()}>
            保存配置
          </Button>
        </Space>
      </div>

      {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} /> : null}
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 14 }}
        message="修改即时生效"
        description="仓库选项保存后，新建/编辑任务页的仓库与分支下拉立即更新；默认用户保存后立即创建用户名尚不存在的账号，已存在的账号（包括用户已改密、管理员重置过密码或修改过资料的账号）不会被覆盖或重置。密码不会回显，编辑已有条目时留空表示保持配置文件中的原密码；删除默认用户条目不会删除已创建的账号。"
      />

      {seedResult ? (
        <Alert
          type={seedResult.skipped.some((item) => item.reason !== "用户已存在，未覆盖") ? "warning" : "success"}
          showIcon
          closable
          onClose={() => setSeedResult(null)}
          style={{ marginBottom: 14 }}
          message="上次保存的默认用户处理结果"
          description={
            <Space direction="vertical" size={2}>
              <span>
                新创建账号：
                {seedResult.created.length > 0 ? seedResult.created.join("、") : "无"}
              </span>
              {seedResult.skipped.length > 0 ? (
                <span>
                  跳过条目：
                  {seedResult.skipped.map((item) => `${item.username}（${item.reason}）`).join("；")}
                </span>
              ) : (
                <span>跳过条目：无</span>
              )}
            </Space>
          }
        />
      ) : null}

      <div style={{ marginBottom: 24 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div>
            <Typography.Text strong style={{ fontSize: 15 }}>
              仓库管理（供用户选择代码仓）
            </Typography.Text>
            <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
              这里配置的仓库地址与分支会出现在新建/编辑任务页的“代码仓库”下拉选项中，用户也可自由填写；分支可留空。
            </div>
          </div>
          <Button
            type="dashed"
            icon={<PlusOutlined />}
            onClick={() => setRepoRows((prev) => [...prev, { key: nextRowKey(), url: "", branches: [] }])}
          >
            添加仓库
          </Button>
        </div>
        <Space direction="vertical" style={{ width: "100%", marginTop: 12 }} size={8}>
          {repoRows.length === 0 ? (
            <div className="muted" style={{ fontSize: 13 }}>
              暂未配置仓库选项，新建任务时仍可手动填写任意仓库地址。
            </div>
          ) : (
            repoRows.map((row, index) => (
              <div
                key={row.key}
                style={{
                  border: "1px solid #e5e9f2",
                  borderRadius: 8,
                  padding: 10,
                  background: "#f8fafc",
                  display: "flex",
                  gap: 8,
                  alignItems: "flex-start",
                  flexWrap: "wrap",
                }}
              >
                <Input
                  value={row.url}
                  onChange={(event) => updateRepo(row.key, { url: event.target.value })}
                  placeholder={`仓库 #${index + 1} Git 地址（https://、ssh://、git://、file:// 或 git@host:path）`}
                  style={{ flex: "1 1 360px", minWidth: 260 }}
                />
                <Select
                  mode="tags"
                  value={row.branches}
                  onChange={(value) => updateRepo(row.key, { branches: value })}
                  tokenSeparators={[",", " ", "\n"]}
                  placeholder="分支（可输入多个，回车或逗号分隔）"
                  style={{ flex: "1 1 260px", minWidth: 220 }}
                />
                <Button
                  danger
                  icon={<DeleteOutlined />}
                  onClick={() => setRepoRows((prev) => prev.filter((item) => item.key !== row.key))}
                >
                  移除
                </Button>
              </div>
            ))
          )}
        </Space>
      </div>

      <div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div>
            <Typography.Text strong style={{ fontSize: 15 }}>
              默认用户（defaultUsers）
            </Typography.Text>
            <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
              仅创建用户名尚不存在的账号；用户名 3-32 位，密码 8-128 位，显示名称最多 64 个字符。
            </div>
          </div>
          <Button
            type="dashed"
            icon={<PlusOutlined />}
            onClick={() =>
              setUserRows((prev) => [
                ...prev,
                {
                  key: nextRowKey(),
                  username: "",
                  password: "",
                  displayName: "",
                  role: "member",
                  existing: false,
                },
              ])
            }
          >
            添加默认用户
          </Button>
        </div>
        <Space direction="vertical" style={{ width: "100%", marginTop: 12 }} size={8}>
          {userRows.length === 0 ? (
            <div className="muted" style={{ fontSize: 13 }}>
              暂未配置默认用户。
            </div>
          ) : (
            userRows.map((row, index) => (
              <div
                key={row.key}
                style={{
                  border: "1px solid #e5e9f2",
                  borderRadius: 8,
                  padding: 10,
                  background: "#f8fafc",
                  display: "flex",
                  gap: 8,
                  alignItems: "flex-start",
                  flexWrap: "wrap",
                }}
              >
                <Space size={6} style={{ width: 110, height: 32, alignItems: "center" }}>
                  <Tag color={row.existing ? "default" : "blue"}>{row.existing ? "已配置" : "新增"}</Tag>
                  <span className="muted" style={{ fontSize: 12 }}>
                    #{index + 1}
                  </span>
                </Space>
                <Input
                  value={row.username}
                  disabled={row.existing}
                  onChange={(event) => updateUser(row.key, { username: event.target.value })}
                  placeholder="用户名（3-32 位）"
                  style={{ width: 170 }}
                  autoComplete="off"
                />
                <Input
                  value={row.displayName}
                  onChange={(event) => updateUser(row.key, { displayName: event.target.value })}
                  placeholder="显示名称（可选）"
                  maxLength={64}
                  style={{ width: 170 }}
                />
                <Select
                  value={row.role}
                  onChange={(value) => updateUser(row.key, { role: value as "admin" | "member" })}
                  style={{ width: 130 }}
                  options={[
                    { value: "member", label: "成员" },
                    { value: "admin", label: "管理员" },
                  ]}
                />
                <Input.Password
                  value={row.password}
                  onChange={(event) => updateUser(row.key, { password: event.target.value })}
                  placeholder={row.existing ? "新密码（留空保持原密码）" : "初始密码（8-128 位）"}
                  style={{ flex: "1 1 220px", minWidth: 190 }}
                  autoComplete="new-password"
                />
                <Button
                  danger
                  icon={<DeleteOutlined />}
                  onClick={() => setUserRows((prev) => prev.filter((item) => item.key !== row.key))}
                >
                  移除
                </Button>
              </div>
            ))
          )}
        </Space>
      </div>
    </div>
  );
}
