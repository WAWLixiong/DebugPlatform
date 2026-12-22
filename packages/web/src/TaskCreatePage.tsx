import { useEffect, useState } from "react";
import { Alert, AutoComplete, Button, Form, Input, InputNumber, Select, Space, Spin, Upload, App as AntApp } from "antd";
import { DeleteOutlined, InboxOutlined, PlusOutlined, RocketOutlined, SaveOutlined } from "@ant-design/icons";
import type { UploadFile } from "antd";
import { getTaskRepositories, type AttachmentView } from "@platform/shared";
import { attachmentApi, errorText, formatBytes, taskApi } from "./api";
import { navigate } from "./nav";
import type { PageProps } from "./App";

interface TaskFormValues {
  title: string;
  description?: string;
  occurredAt: string;
  romVersion?: string;
  executionTimeoutMinutes?: number | null;
}

interface RepoRow {
  url: string;
  branch: string;
  commit: string;
}

const EMPTY_REPO_ROW: RepoRow = { url: "", branch: "", commit: "" };

function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function toLocalDateTimeInput(iso: string | null): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseLocalDateTime(value: string): Date | null {
  const text = value.trim();
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function TaskCreatePage({ me, taskId }: PageProps & { taskId?: string }) {
  const { message } = AntApp.useApp();
  const isEdit = Boolean(taskId);
  const [form] = Form.useForm<TaskFormValues>();
  const [attachments, setAttachments] = useState<AttachmentView[]>([]);
  const [removedAttachmentIds, setRemovedAttachmentIds] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState<"draft" | "start" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingTask, setLoadingTask] = useState(isEdit);
  const [editingStatus, setEditingStatus] = useState<string | null>(null);
  const [idempotencyKey] = useState<string>(() => newIdempotencyKey());
  const [fileList, setFileList] = useState<UploadFile[]>([]);
  const [repoRows, setRepoRows] = useState<RepoRow[]>([{ ...EMPTY_REPO_ROW }]);

  const maxBytes = me.config.maxAttachmentBytes;
  const defaultTimeoutMinutes = Math.max(1, Math.round(me.config.defaultExecutionTimeoutSec / 60));
  const repositoryOptions = me.config.repositoryOptions ?? [];
  const isCancelledEdit = isEdit && editingStatus === "cancelled";

  useEffect(() => {
    if (!taskId) return;
    let cancelled = false;
    setLoadingTask(true);
    setLoadError(null);
    taskApi
      .get(taskId)
      .then((detail) => {
        if (cancelled) return;
        const task = detail.task;
        if (task.status !== "draft" && task.status !== "cancelled") {
          setLoadError("只有草稿或已取消状态的任务可以修改");
          return;
        }
        setEditingStatus(task.status);
        form.setFieldsValue({
          title: task.title,
          description: task.description,
          occurredAt: toLocalDateTimeInput(task.occurredAt) ?? "",
          romVersion: task.romVersion ?? "",
          executionTimeoutMinutes:
            task.executionTimeoutSeconds !== null && task.executionTimeoutSeconds !== undefined
              ? task.executionTimeoutSeconds / 60
              : null,
        });
        const repos = getTaskRepositories(task);
        setRepoRows(
          repos.length > 0
            ? repos.map((repo) => ({
                url: repo.url,
                branch: repo.branch ?? "",
                commit: repo.commit ?? "",
              }))
            : [{ ...EMPTY_REPO_ROW }],
        );
        const existing = task.attachments ?? [];
        setAttachments(existing);
        setFileList(
          existing.map((att) => ({ uid: att.id, name: att.filename, status: "done" as const, size: att.size })),
        );
      })
      .catch((err) => {
        if (!cancelled) setLoadError(errorText(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingTask(false);
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, form]);

  const handleUpload = async (file: File): Promise<AttachmentView | null> => {
    if (file.size > maxBytes) {
      message.error(`文件 ${file.name} 超过大小限制（最大 ${formatBytes(maxBytes)}）`);
      return null;
    }
    setUploading(true);
    setError(null);
    try {
      const result = await attachmentApi.upload(file);
      setAttachments((prev) => [...prev, result.attachment]);
      message.success(`已上传 ${file.name}`);
      return result.attachment;
    } catch (err) {
      const text = errorText(err);
      setError(text);
      message.error(text);
      return null;
    } finally {
      setUploading(false);
    }
  };

  const removeAttachment = async (attachment: AttachmentView) => {
    if (isEdit && attachment.taskId) {
      // Existing draft attachments are unlinked when the draft is saved.
      setAttachments((prev) => prev.filter((item) => item.id !== attachment.id));
      setFileList((prev) => prev.filter((item) => item.uid !== attachment.id));
      setRemovedAttachmentIds((prev) => (prev.includes(attachment.id) ? prev : [...prev, attachment.id]));
      return;
    }
    try {
      await attachmentApi.remove(attachment.id);
      setAttachments((prev) => prev.filter((item) => item.id !== attachment.id));
      setFileList((prev) => prev.filter((item) => item.uid !== attachment.id));
    } catch (err) {
      message.error(errorText(err));
    }
  };

  const submit = async (mode: "draft" | "start") => {
    setError(null);
    let values: TaskFormValues;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    const repositories: Array<{ url: string; branch: string | null; commit: string | null }> = [];
    for (const row of repoRows) {
      const url = row.url.trim();
      const branch = row.branch.trim();
      const commit = row.commit.trim();
      if (!url && !branch && !commit) continue;
      if (!url) {
        const text = "请填写每个代码仓库的 URL，或移除空白仓库行";
        setError(text);
        message.error(text);
        return;
      }
      repositories.push({ url, branch: branch || null, commit: commit || null });
    }
    const occurredAtDate = parseLocalDateTime(values.occurredAt ?? "");
    if (!occurredAtDate) {
      const text = "请选择问题发生时间点";
      setError(text);
      message.error(text);
      return;
    }
    const timeoutMinutes =
      values.executionTimeoutMinutes === null || values.executionTimeoutMinutes === undefined
        ? null
        : values.executionTimeoutMinutes;
    const body: Record<string, unknown> = {
      title: values.title.trim(),
      description: values.description?.trim() ?? "",
      occurredAt: occurredAtDate.toISOString(),
      romVersion: values.romVersion?.trim() ? values.romVersion.trim() : null,
      executionTimeoutSeconds: timeoutMinutes === null ? null : Math.round(timeoutMinutes * 60),
      attachmentIds: attachments.map((item) => item.id),
      repositories,
      ...(isEdit ? {} : { idempotencyKey }),
    };
    setSubmitting(mode);
    try {
      let createdId: string;
      if (taskId) {
        await taskApi.update(taskId, body);
        for (const removedId of removedAttachmentIds) {
          await attachmentApi.remove(removedId).catch(() => undefined);
        }
        setRemovedAttachmentIds([]);
        if (mode === "start") {
          await taskApi.start(taskId);
          message.success(isCancelledEdit ? "修改已保存并重新启动" : "草稿已保存并启动");
        } else {
          message.success(isCancelledEdit ? "修改已保存，任务仍为已取消状态" : "草稿修改已保存");
        }
        createdId = taskId;
      } else {
        const created = await taskApi.create(body, idempotencyKey);
        createdId = created.task.id;
        if (mode === "start") {
          await taskApi.start(createdId);
          message.success("任务已创建并启动");
        } else {
          message.success("草稿已保存");
        }
      }
      navigate(`/tasks/${encodeURIComponent(createdId)}`);
    } catch (err) {
      const text = errorText(err);
      setError(text);
      message.error(text);
    } finally {
      setSubmitting(null);
    }
  };

  if (loadingTask) {
    return (
      <div className="page-card" style={{ textAlign: "center", padding: 60 }}>
        <Spin size="large" tip="正在加载任务..." />
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="page-card">
        <Alert
          type="error"
          showIcon
          message="无法编辑任务"
          description={loadError}
          action={
            <Space>
              <Button onClick={() => navigate(taskId ? `/tasks/${encodeURIComponent(taskId)}` : "/tasks")}>
                返回
              </Button>
            </Space>
          }
        />
      </div>
    );
  }

  return (
    <div className="page-card">
      <div className="page-head">
        <div>
          <h2 className="page-title">
            {isCancelledEdit ? "编辑已取消任务" : isEdit ? "编辑草稿" : "新建定位任务"}
          </h2>
          <div className="page-subtitle">
            {isCancelledEdit
              ? "任务已取消，可修改标题、描述、代码仓库或附件；点击「保存并重新启动」会保留历史执行与报告并启动新一轮分析"
              : isEdit
                ? "修改标题、描述、代码仓库或附件后保存；保存并启动会按最新内容重新规划执行"
                : "平台会根据描述、附件与仓库自动规划 log / image / code / validation / summary 执行并聚合证据报告"}
          </div>
        </div>
        <Button onClick={() => navigate(taskId ? `/tasks/${encodeURIComponent(taskId)}` : "/tasks")}>
          {isEdit ? "返回任务详情" : "返回列表"}
        </Button>
      </div>

      {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 14 }} /> : null}
      {isCancelledEdit ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 14 }}
          message="该任务已取消"
          description="仅保存修改不会改变取消状态；点击「保存并重新启动」会保留已产生的历史执行与报告，并启动新一轮分析（从未启动过的任务仍为第 1 轮）。"
        />
      ) : null}

      <Form<TaskFormValues> form={form} layout="vertical" requiredMark={false} style={{ maxWidth: 900 }}>
        <Form.Item
          name="title"
          label="问题标题"
          rules={[
            { required: true, message: "请输入问题标题" },
            { max: 200, message: "标题最多 200 个字符" },
          ]}
        >
          <Input placeholder="例如：服务启动后接口 502，日志出现 connection refused" maxLength={200} showCount />
        </Form.Item>

        <Form.Item
          name="occurredAt"
          label="问题发生时间点"
          rules={[{ required: true, message: "请选择问题发生时间点" }]}
          extra="必填，用于对齐日志时间线、定位问题首次发生或复现的时间点"
        >
          <Input type="datetime-local" style={{ maxWidth: 320 }} />
        </Form.Item>

        <Form.Item
          name="romVersion"
          label="ROM 版本（可选）"
          rules={[{ max: 120, message: "ROM 版本最多 120 个字符" }]}
        >
          <Input placeholder="例如：HarmonyOS 5.0.0.120 / 设备构建号" maxLength={120} style={{ maxWidth: 480 }} />
        </Form.Item>

        <Form.Item
          name="executionTimeoutMinutes"
          label="运行执行时长（可选）"
          extra={`每个分析 Execution 的超时上限；留空使用平台默认值（${defaultTimeoutMinutes} 分钟 / ${Math.round(me.config.defaultExecutionTimeoutSec)} 秒）`}
          rules={[
            {
              validator: (_, value) => {
                if (value === null || value === undefined || value === "") return Promise.resolve();
                if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
                  return Promise.reject(new Error("运行执行时长必须是整数分钟"));
                }
                if (value < 1 || value > 1440) {
                  return Promise.reject(new Error("运行执行时长需在 1 到 1440 分钟之间"));
                }
                return Promise.resolve();
              },
            },
          ]}
        >
          <InputNumber
            min={1}
            max={1440}
            precision={0}
            placeholder={`留空默认 ${defaultTimeoutMinutes} 分钟`}
            addonAfter="分钟"
            style={{ width: 260 }}
          />
        </Form.Item>

        <Form.Item name="description" label="问题描述 / 日志摘要">
          <Input.TextArea
            rows={7}
            maxLength={20000}
            showCount
            placeholder={
              "尽量描述：现象、复现步骤、预期结果、已排查内容。\n" +
              "可以直接粘贴关键日志片段，或把完整日志 / 截图作为附件上传。"
            }
          />
        </Form.Item>

        <Form.Item label={`代码仓库（可选，可添加多个，当前 ${repoRows.filter((row) => row.url.trim()).length} 个）`}>
          <Space direction="vertical" style={{ width: "100%" }} size={8}>
            {repositoryOptions.length > 0 ? (
              <Space wrap size={8} style={{ width: "100%" }}>
                <span className="muted" style={{ fontSize: 13 }}>
                  从平台已配置仓库选择（共 {repositoryOptions.length} 个）：
                </span>
                <Select
                  showSearch
                  optionFilterProp="label"
                  placeholder="选择仓库快速填入"
                  style={{ minWidth: 360, flex: "1 1 360px" }}
                  value={null}
                  options={repositoryOptions.map((option) => ({
                    value: option.url,
                    label: option.url,
                  }))}
                  onChange={(url: string) => {
                    setRepoRows((prev) => {
                      const emptyIndex = prev.findIndex(
                        (row) => !row.url.trim() && !row.branch.trim() && !row.commit.trim(),
                      );
                      if (emptyIndex >= 0) {
                        return prev.map((row, i) => (i === emptyIndex ? { ...row, url } : row));
                      }
                      if (prev.some((row) => row.url.trim() === url)) return prev;
                      if (prev.length >= 10) return prev;
                      return [...prev, { ...EMPTY_REPO_ROW, url }];
                    });
                  }}
                />
              </Space>
            ) : (
              <Alert
                type="info"
                showIcon
                message="尚未配置仓库候选项，可直接手动填写任意 Git 地址"
                description={
                  me.user.role === "admin"
                    ? "可在左侧「仓库与用户配置」的“仓库管理”中添加常用仓库与分支，保存后此处会立即出现下拉选项。"
                    : "如需从预设仓库列表中选择，请联系管理员在「仓库与用户配置」中添加仓库。"
                }
                action={
                  me.user.role === "admin" ? (
                    <Button size="small" onClick={() => navigate("/config")}>
                      去配置仓库
                    </Button>
                  ) : undefined
                }
              />
            )}
            {repoRows.map((row, index) => {
              const matchedOption = repositoryOptions.find((option) => option.url === row.url.trim());
              const branchOptions = (matchedOption?.branches ?? []).map((branch) => ({ value: branch }));
              return (
                <Space.Compact key={index} style={{ width: "100%" }}>
                  <AutoComplete
                    value={row.url}
                    options={repositoryOptions.map((option) => ({ value: option.url }))}
                    onChange={(value) => {
                      setRepoRows((prev) => prev.map((item, i) => (i === index ? { ...item, url: value } : item)));
                    }}
                    placeholder={`仓库 #${index + 1} Git 地址（可选择或输入）`}
                    style={{ width: "55%" }}
                  />
                  <AutoComplete
                    value={row.branch}
                    options={branchOptions}
                    onChange={(value) => {
                      setRepoRows((prev) => prev.map((item, i) => (i === index ? { ...item, branch: value } : item)));
                    }}
                    placeholder={matchedOption ? "分支（可选，可选择或输入）" : "分支（可选）"}
                    style={{ width: "20%" }}
                  />
                  <Input
                    value={row.commit}
                    onChange={(event) => {
                      const value = event.target.value;
                      setRepoRows((prev) => prev.map((item, i) => (i === index ? { ...item, commit: value } : item)));
                    }}
                    placeholder="Commit（可选）"
                    style={{ width: "20%" }}
                  />
                  <Button
                    icon={<DeleteOutlined />}
                    title="移除该仓库"
                    onClick={() => {
                      setRepoRows((prev) =>
                        prev.length <= 1
                          ? [{ ...EMPTY_REPO_ROW }]
                          : prev.filter((_, i) => i !== index),
                      );
                    }}
                  />
                </Space.Compact>
              );
            })}
            <Button
              type="dashed"
              icon={<PlusOutlined />}
              disabled={repoRows.length >= 10}
              onClick={() => setRepoRows((prev) => [...prev, { ...EMPTY_REPO_ROW }])}
            >
              添加仓库
            </Button>
          </Space>
          <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
            仓库地址和分支可从平台“仓库与用户配置”的仓库管理中预先配置并在此选择，也可自行填写；提供仓库后会额外规划代码分析与验证执行；每个 Execution 会逐个克隆全部仓库到独立目录，需要目标机器具备 git 能力（最多 10 个仓库）。
          </div>
        </Form.Item>

        <Form.Item label={`附件（日志、截图等，单个文件 ≤ ${formatBytes(maxBytes)}）`}>
          <Upload.Dragger
            multiple
            fileList={fileList}
            disabled={uploading}
            beforeUpload={(file) => {
              void handleUpload(file as unknown as File).then((attachment) => {
                if (attachment) {
                  setFileList((prev) => [
                    ...prev,
                    {
                      uid: attachment.id,
                      name: file.name,
                      status: "done",
                      size: file.size,
                    },
                  ]);
                }
              });
              return false;
            }}
            onRemove={(file) => {
              const attachment = attachments.find((item) => item.id === file.uid);
              if (attachment) void removeAttachment(attachment);
              return false;
            }}
            showUploadList={{ showPreviewIcon: false }}
          >
            <p className="ant-upload-drag-icon">
              <InboxOutlined />
            </p>
            <p className="ant-upload-text">
              {uploading ? "正在上传，请稍候..." : "点击或拖拽文件到此处上传"}
            </p>
            <p className="ant-upload-hint">
              上传采用原始二进制流与内容寻址存储；可执行文件与含路径穿越的压缩包会被安全扫描拒绝；zip 压缩包会在运行 Agent 前由平台安全解压到各 Execution 独立目录（原始 zip 保留备查）
            </p>
          </Upload.Dragger>
        </Form.Item>

        {attachments.length > 0 ? (
          <div style={{ marginBottom: 18 }}>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>已上传附件（{attachments.length}）</div>
            <Space direction="vertical" style={{ width: "100%" }} size={8}>
              {attachments.map((item) => (
                <div
                  key={item.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    border: "1px solid #e5e9f2",
                    borderRadius: 8,
                    padding: "8px 12px",
                    background: "#f8fafc",
                  }}
                >
                  <Space wrap size={10}>
                    <span style={{ fontWeight: 500 }}>{item.filename}</span>
                    <span className="muted">{formatBytes(item.size)}</span>
                    <span className="muted mono">{item.contentType}</span>
                    <span className="muted mono">{item.checksum.slice(0, 12)}</span>
                  </Space>
                  <Button
                    size="small"
                    danger
                    type="text"
                    icon={<DeleteOutlined />}
                    onClick={() => void removeAttachment(item)}
                  >
                    移除
                  </Button>
                </div>
              ))}
            </Space>
          </div>
        ) : null}

        <Space size={12}>
          <Button
            type="primary"
            icon={<RocketOutlined />}
            loading={submitting === "start"}
            disabled={submitting !== null || uploading}
            onClick={() => void submit("start")}
          >
            {isCancelledEdit ? "保存并重新启动" : isEdit ? "保存并启动" : "创建并启动"}
          </Button>
          <Button
            icon={<SaveOutlined />}
            loading={submitting === "draft"}
            disabled={submitting !== null || uploading}
            onClick={() => void submit("draft")}
          >
            {isCancelledEdit ? "仅保存修改" : isEdit ? "保存修改" : "仅保存草稿"}
          </Button>
        </Space>
      </Form>
    </div>
  );
}
