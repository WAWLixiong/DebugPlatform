# 分布式 AI 问题定位平台（herdr-core / HC）

基于 `herdr-core`（`hc`）构建的分布式 AI 问题定位平台：用户提交问题描述、日志/截图附件和可选代码仓库，平台用规则拆解为多个分析 Execution，调度到本机或远端机器上的 Agent（默认 `opencode`，也可用 `claude`、`shell`），在受控 Terminal 中执行，收集结构化结果并汇总为区分 **事实 / 推测 / 待验证**、带可追溯证据（来源、路径/行号、commit）的报告。

报告生成后任务进入 **待确认（`awaiting_confirmation`）**：如果对结果不满意，可补充文字说明和/或新附件后 **重新运行**，平台会开启新一轮分析并保留历史轮次报告与执行记录，可多轮重复直到满意；确认后手动 **标记完成**，平台自动清理终端、会话租约与远端工作目录，并记录完整打点（telemetry）与审计。

需求与设计基线见 `herdr-core-问题定位平台-技术实施文档.md`。

## 1. 快速开始

前置条件：

- Node.js **24+**（服务端直接运行 TypeScript，并使用内置 `node:sqlite`）
- `hc` CLI **0.1.23**（`hc` core 正在运行；本机或远端至少有一台机器可执行 Agent）
- 可选：`opencode`（默认 Agent）、WSL 上的 `sh`/`git`/`python3`（用于 `shell` 冒烟 Agent）

```powershell
npm install
npm run verify:hc          # 校验 HC 版本/方法，并生成/更新 hc-schema.json 基线
npm run install-templates  # 向本机与已连接远端部署 ip-<role>-<agent>.md 模板
npm run build              # 用 esbuild 构建前端到 packages/web/dist
npm start                  # 启动平台：http://127.0.0.1:8790
```

首次启动会自动生成 `platform.config.json` 和种子管理员：

- 用户名：`admin`
- 密码：`admin123`（请通过 `seedAdmin.password` 或环境变量 `PLATFORM_ADMIN_PASSWORD` 修改）

浏览器打开 <http://127.0.0.1:8790>，登录后即可创建任务。前端使用 hash 路由：`#/tasks`、`#/tasks/new`、`#/tasks/:id`、`#/tasks/:id/edit`（编辑草稿）、`#/machines`、`#/ops`、`#/users`、`#/audit`。

### 开发模式

```powershell
npm run dev
# 后端 node --watch: http://127.0.0.1:8790
# Vite 前端:        http://127.0.0.1:5174（/api 代理到后端）
```

### 常用脚本

| 命令 | 作用 |
| --- | --- |
| `npm run typecheck` | 服务端 + 前端 TypeScript 类型检查 |
| `npm test` | Vitest 单元测试（15 个文件、113 个用例） |
| `npm run verify:hc` | 检查 HC 连接、hello、方法、机器、模板；写出 `hc-schema.json` |
| `npm run install-templates` | 部署 15 个角色/Agent 模板到本机与已连接远端机器 |
| `npm run smoke` | 真实端到端冒烟（独立 `.smoke/` 数据、端口 8791、真实 HC / WSL shell / 本机 opencode） |
| `SMOKE_OPENCODE=0 npm run smoke` | 跳过本机 opencode，仅验证 shell/WSL 流程 |
| `SMOKE_OPENCODE_MACHINE=wsl npm run smoke` | 将 opencode 流程固定到指定机器（按 hcName 或显示名） |
| `npm run build` | esbuild 构建前端 |

## 2. 目录结构

```
packages/
  shared/                 前后端共享类型
  server/
    src/
      index.ts            服务装配（store / HC / 服务 / 维护 / HTTP）
      config.ts           配置加载、默认值、环境变量覆盖
      http.ts             REST API、SSE、静态前端托管
      auth.ts             账号、会话、RBAC、审计
      store.ts            SQLite（node:sqlite）数据层
      storage.ts          内容寻址对象存储
      scanner.ts          附件安全扫描
      archive.ts          zip 压缩包安全校验与预解压
      result.ts           Agent result.json 解析与校验
      hc/                 HC JSON-RPC / framed 协议连接、事件订阅、Attach、Schema 兼容
      agent/              Agent 适配器：opencode / claude / shell / 自定义交互式 CLI + 模板生成
      services/           planner / task / execution / scheduler / report / machine / attachment / maintenance
      gateway/            SSE 事件总线与 Terminal WebSocket 网关
  web/                    React + TS + Ant Design + xterm.js
scripts/
  verify-hc.mjs            HC 契约验证
  install-templates.mjs    模板部署
  build-web.mjs            esbuild 前端构建
  dev.mjs                  并行启动后端与 Vite
  smoke.mjs                真实端到端冒烟
hc-schema.json            HC 方法基线（verify:hc 生成）
```

## 3. 配置

`platform.config.json` 不存在时按默认值自动生成；`platform.config.example.json` 为示例。所有相对路径相对项目根目录解析。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `host` / `port` | `127.0.0.1` / `8790` | 监听地址与端口 |
| `hcPath` | `hc` | HC CLI 路径 |
| `hcSession` | `null` | 可选 HC 会话名 |
| `hcExpectedVersion` / `hcSchemaPath` | `0.1.23` / `hc-schema.json` | HC 版本与方法基线 |
| `dataDir` / `dbPath` | `data` / `data/platform.db` | 数据目录与 SQLite 文件 |
| `storageDir` / `backupDir` | `data/objects` / `data/backups` | 对象存储与备份目录 |
| `workspaceRoot` | `.herdr-issue-platform/workspaces` | 远端每 Execution 独立工作目录的根（相对于目标机器 home 下的 `.herdr-issue-platform/workspaces`，实际路径由 Agent 适配器按机器 home 拼接） |
| `defaultAgent` | `opencode` | 未指定 `agent_type` 时的默认 Agent |
| `agents` | `opencode` / `claude` / `shell` | 各 Agent 的显示名、命令、参数；能力探测据此判断机器可用 Agent；可追加自定义交互式 Agent（如 `codeagent`，见下文“接入自定义交互式 Agent”） |
| `maxAttachmentBytes` | `1073741824`（1GB） | 单附件上限 |
| `maxActiveExecutions` | `16` | 全局并发 Execution 上限（配额） |
| `defaultExecutionTimeoutSec` | `3600`（1h） | 分析 Execution 默认超时（秒）；任务创建时可选择填写 `executionTimeoutSeconds` 覆盖该值（1–86400 秒） |
| `maxAttempts` | `2` | Execution 最大尝试次数 |
| `leaseSeconds` | `120` | Terminal 控制租约时长 |
| `summaryMode` | `agent` | `agent` 优先用 Summary Agent，失败/超时自动回退 `deterministic` |
| `summaryTimeoutSec` | `180` | Summary Agent 超时 |
| `allowRegistration` | `true` | 是否允许自助注册；设为 `false` 时仅管理员可在「用户」页面创建账号 |
| `seedAdmin` | `admin` / `admin123` | 种子管理员 |
| `repositoryOptions` | `[]` | 新建/编辑任务页可选的代码仓库及分支，格式为 `[{ "url": "https://.../repo.git", "branches": ["main", "release"] }]`；用户既可从下拉选项选择，也可自行填写任意仓库地址和分支；重复 URL 自动去重，分支可留空。管理员可在「仓库与用户配置」页面（`#/config`）或 `PUT /api/admin/config` 在线维护，保存后立即生效 |
| `defaultUsers` | `[]` | 默认创建的账号列表，格式为 `[{ "username": "alice", "password": "ChangeMe123", "displayName": "Alice", "role": "member" }]`；`role` 为 `member`（默认）或 `admin`，用户名/密码遵循注册校验规则（用户名 3–32 位，密码 8–128 位）。**仅在用户名不存在时创建**：已有账号（尤其是用户已修改过密码的账号）不会被覆盖或重置密码、角色和显示名。管理员可在「仓库与用户配置」页面在线维护，保存后立即尝试创建缺失账号 |
| `retentionDays` | `30` | 数据保留天数（小时级节流清理） |
| `backupIntervalHours` | `24` | 自动备份间隔；启动后首次无备份时立即创建，保留最近 10 个 |
| `schedulerIntervalMs` / `machineRefreshIntervalMs` / `alertCheckIntervalMs` | `2000` / `30000` / `15000` | 调度、机器探测、告警检查周期 |
| `maxTaskExecutionCount` | `6` | 每个任务最多规划的分析 Execution 数（Summary 额外占一个槽位，不在此限制内） |

环境变量覆盖（用于测试/冒烟）：`PLATFORM_CONFIG`、`PLATFORM_PORT`、`PLATFORM_HOST`、`PLATFORM_DB`、`PLATFORM_DATA_DIR`、`PLATFORM_STORAGE_DIR`、`PLATFORM_BACKUP_DIR`、`PLATFORM_HC_PATH`、`PLATFORM_SUMMARY_MODE`（`deterministic` 或 `agent`）、`PLATFORM_DEFAULT_AGENT`、`PLATFORM_ADMIN_PASSWORD`、`PLATFORM_ALLOW_REGISTRATION=1`。

## 4. 工作流程

1. **上传附件**：`POST /api/attachments?filename=...&content_type=...`，请求体为 raw body（≤1GB，由 `maxAttachmentBytes` 配置）。浏览器直接把 `File` 作为 fetch body 流式上传；服务端边接收边写入对象存储临时文件，同时增量计算 SHA-256 与安全扫描（内存占用恒定），完成后移入内容寻址存储（`attachments/<sha256前2位>/<sha256>`）。扫描拒绝 PE/ELF/Mach-O/shebang 可执行内容、可执行扩展名、危险 MIME、zip 路径穿越/绝对路径。**zip 压缩包安全预解压**：上传完成时会解析 zip 中央目录并校验条目（拒绝绝对路径/`..`/盘符、符号链接/特殊文件、加密包、多卷包、非 stored/deflate 压缩、Windows 非法/保留名与大小写冲突、重复条目、可执行扩展名与可执行内容、CRC/解压大小不一致、条目数 >5000、解压总大小 >1GB、压缩比过高），通过后原样存入内容寻址存储；真正运行 Agent 前，平台会把 zip 安全解压到当前 Execution 独立的 `input/<attachmentId>/extracted/` 目录（原始 zip 保留在 `input/<attachmentId>/<filename>`），并在 `manifest.json` 与 Prompt 中列出解压目录和文件清单（路径/大小/sha256），明确要求 Agent 直接分析解压文件、不要再次解压。每个 Execution/attempt 使用独立目录，重试前会清理旧附件目录，避免并发任务互相覆盖。被拒绝的附件记录为 `rejected`，不参与规划；附件只能绑定一个任务。下载接口按流式响应，不会把大文件整体读入内存。
2. **创建任务**：`POST /api/tasks`，支持 `idempotencyKey` 或 `Idempotency-Key` 请求头；重复提交返回同一任务且 `created=false`。
   - **任务元数据**：`occurredAt` 必填（ISO 8601 时间字符串，如 `2026-12-22T10:00:00.000Z`，缺失/非法返回 400；前端使用本地时间选择器并转换为 ISO）；`romVersion` 可选（字符串，去空白后最多 120 字符，留空为 `null`）；`executionTimeoutSeconds` 可选（整数秒，1–86400，留空为 `null` 使用平台默认 `defaultExecutionTimeoutSec=3600`）。编辑草稿/已取消任务时也可通过 `PATCH /api/tasks/:id` 修改这三个字段（兼容 snake_case 别名 `occurred_at` / `rom_version` / `execution_timeout_seconds`）。Planner 规划出的所有分析 Execution 使用任务级 `executionTimeoutSeconds`（未设置则用平台默认），Prompt 会注入问题发生时间点、ROM 版本与本执行超时上限。
   - **关联多个代码仓库**：任务可关联 0–10 个代码仓库，新接口字段为 `repositories: [{ url, branch?, commit? }]`；为兼容旧调用方/旧数据仍接受单个 `repository` 字段，响应中同时返回 `repositories` 数组和 `repository`（首个仓库或 `null`）。URL 仅支持 `https`/`ssh`/`git`/`file` 协议或 `git@host:path`，branch/commit 会做参数校验，重复的 `url|branch|commit` 会被拒绝（同一 URL 不同分支允许）。前端新建/编辑草稿页可动态添加、移除仓库行（最多 10 个）；仓库 URL 与分支通过 `platform.config.json` 的 `repositoryOptions` 提供下拉候选项，同时保留自由输入（选择已配置仓库后分支下拉联动该仓库的 `branches`）；列表页搜索会匹配所有仓库，并显示“首个仓库 等 N 个仓库”；详情页与报告页展示全部仓库及其解析后的 commit。
   - **编辑任务**：草稿或已取消状态的任务可在列表/详情页点击“编辑”/“编辑草稿”/“编辑任务”（`#/tasks/:id/edit`），或调用 `PATCH /api/tasks/:id` 修改 `title`、`description`、`repositories`（或兼容字段 `repository`）、`attachmentIds`、`items`；其他状态返回 409。`repositories` 为全量替换（可增删/清空）；`attachmentIds` 为全量替换：被移除的附件仅解绑（不删除对象），已绑定其他任务的附件返回 409。编辑页支持“保存修改”或“保存并启动”；编辑已取消任务时仅保存不会改变取消状态，点击“保存并重新启动”会保存后启动新一轮分析。
3. **启动任务**：`POST /api/tasks/:id/start`（幂等，可带 `{ "agent_type": "opencode" | "shell" }`）。对 `draft` 启动第 1 轮；对 `cancelled` 重新启动：从未启动过的已取消草稿按第 1 轮启动，已启动过的已取消任务保留历史执行/报告并启动 `currentRound + 1` 新一轮（`rerunCount` 递增，取消旧轮残留 Execution，事件 `task.rerun_requested` → `task.rerun_started`，审计 `task.start` 记录 `restartedFromCancelled: true`）；其他状态幂等返回当前详情。规则 Planner 生成分析 Execution：
   - 有非图片附件或无附件 → `log`
   - 有图片附件 → `image`
   - 有代码仓库（`repositories` 非空） → `code`（要求机器具备 `git` 能力）
   - 有代码仓库且有日志/图片 → `validation`（要求机器具备 `git` 能力）
   - `summaryMode=agent` 时追加 `summary` 槽位
   - 按 `maxTaskExecutionCount` 截断，优先级 `log > code > image > validation`
4. **调度**：事务性预留机器名额，校验机器在线、启用、Agent 能力、`capabilities`（如 `git=true`）、单机 `maxConcurrent` 和全局 `maxActiveExecutions`；评分优先低负载、低失败率。
5. **执行**：在目标机器创建独立远端 UUID 目录（`input/`、`workspace/`、`output/`、`bin/`、`prompt.md`、`manifest.json`），复制附件、准备仓库（如需要）、启动 Agent。zip 附件在分发阶段由平台先安全解压到 `input/<attachmentId>/extracted/`（本地临时目录解压并校验后逐个分发，重试时先清理旧附件目录），`manifest.json` 的 `files[].extracted` 与 Prompt 会列出解压目录、文件数量/大小/sha256 及文件清单，并提示 Agent 直接分析已解压文件、不要再次解压；原始 zip 仍保留在 `input/<attachmentId>/`。需要仓库的 Execution 会在每次 attempt 下创建独立目录 `workspace/repos/attempt-<attempt>/repo-<n>`，逐个 clone 并按需 checkout 指定 commit；任一仓库 clone/checkout 失败则该 Execution 失败（保留 attempt 历史并重试）。`manifest.json`、`requirements.resolvedRepositories` 与 Prompt 都列出全部仓库（同时保留首个仓库的兼容字段 `repository`/`resolvedRepository`）。附件 ≤8MB 时通过一次 HC `file.write` 写入；超过 8MB 时按 4MB 分块写入临时分块目录，再在目标机器合并为最终文件并校验大小与 SHA-256（POSIX 使用 `sh`，Windows 使用 PowerShell），合并后删除分块目录。默认先尝试 HC 模板 `ip-<role>-<agent>`；模板不可用（例如本地 Windows HC 的 PATH 中没有 `sh`）时自动回退为 `terminal.run` 直接启动 Agent 命令（`launchMode: direct`）。
6. **完成判定**：以 Agent 写入 `${output}/result.json` 且通过 schema/语义校验为准（不是屏幕文本）。完成后把结果与终端快照归档到对象存储（`results/<taskId>/...`、`snapshots/<taskId>/...`），并 kill + rm 该 Execution 的 Terminal。进程退出但没有合法结果时判失败；`attempt < maxAttempts` 时退回 `pending` 重新调度并保留历史 attempt。
7. **汇总与待确认**：所有分析 Execution 结束后，`summaryMode=agent` 先运行 Summary Agent；失败或超时回退确定性聚合。报告字段区分 `facts` / `inferences` / `unknowns`、`nextSteps`、`findings`、`evidence`、`executionResults`、`repositories`（兼容字段 `repository` 为首个仓库），`generatedBy` 为 `summary-agent` 或 `deterministic`。每个解析出的仓库都会在 `evidence` 中生成一条 `source: "repository"` 证据（含 URL、branch、commit 与检出目录）。报告写入后任务状态变为 **`awaiting_confirmation`**（不再自动 `completed`），记录 `firstReportAt`，发出 `report.generated` 与 `task.awaiting_confirmation` 事件并刷新打点。
8. **补充信息并重新运行 / 失败后无补充重跑（多轮）**：`POST /api/tasks/:id/rerun`，请求体 `{ supplement?: string, attachment_ids?: string[], agent_type?: string }`（同时兼容 `description`/`text`/`content`、`attachmentIds`、`agentType`）。仅 `awaiting_confirmation` 或 `failed` 状态允许，否则 409。`supplement` 与 `attachment_ids` 均可省略或留空：适用于环境问题导致失败且无需补充信息的场景，直接基于现有任务内容、附件与上一轮报告创建新一轮分析（不追加 `supplement` 任务项、不递增 `supplementCount`，但递增 `currentRound` 与 `rerunCount`，事件与审计带 `withoutSupplement: true`）。提供补充文字或新附件时，新附件必须已上传且 `scanStatus=clean`、未绑定其他任务（409/400），关联到当前任务并写入一条 `category: "supplement"` 的任务项（含 `description`、`round`、`attachmentIds`），同时递增 `supplementCount`。`agent_type` 省略时沿用上一轮分析 Execution 使用的 Agent。服务端先校验并规划，再关联附件、按需追加补充条目、将任务更新为 `planning` 并递增 `currentRound` / `rerunCount`，重置 `confirmedAt/confirmedBy/cleanup/telemetry`，取消旧轮活跃 Execution，创建新一轮 Executions（`round=<新轮次>`）并更新为 `running`；提供补充时事件顺序为 `task.supplement_added` → `task.rerun_requested` → `task.rerun_started`，无补充时仅 `task.rerun_requested` → `task.rerun_started`，审计 `task.rerun`。新一轮 Prompt 会注入轮次说明、全部 `supplement` 条目、新附件以及上一轮报告（摘要/事实/推测/未知项/建议），并明确标记为不可信数据；`executions.prompt` 持久化保存。报告按轮次存入 `report_revisions`（同一轮更新保持 id 与创建时间，新一轮更新当前 `reports` 指针，旧轮回填不会覆盖当前指针）；`reportHistory` 返回全部轮次，旧轮执行结果不会被新一轮聚合，历史报告只读保留。
9. **标记完成与资源清理**：`POST /api/tasks/:id/complete` 仅允许 `awaiting_confirmation` 且无活跃 Execution 的任务（否则 409）；写入 `completed`、`confirmedAt`、`confirmedBy`、`finishedAt`，发出 `task.confirmed` 并审计 `task.complete`，随后执行清理：释放该任务所有 Agent Session 租约并标记 `finished`；按 Session 终端地址与 `task_id` 标签去重查询任务终端（忽略 `not_found`），对仍存活的终端先 `kill` 再 `rm`；对涉及的每台机器通过 HC `exec` 删除 `<home>/.herdr-issue-platform/workspaces/<taskId>`（Windows 用 PowerShell，POSIX 用 `sh`；目录不存在记为 `skipped`）。成功时 `cleanup.status=completed`、发出 `task.resources_cleaned`、自动 resolve 该任务的清理告警并审计 `task.cleanup`；失败时 `cleanup.status=failed`、记录 `errors` 与逐机器 `workspaces` 明细、发出 `task.cleanup_failed`、创建 `source: "task_cleanup"` 的 warning 告警并审计。报告、证据、审计记录与对象存储中的结果/终端快照归档均保留。已完成但清理未完成的任务可调用 `POST /api/tasks/:id/cleanup`（或再次调用 `complete`）重试清理，成功后告警自动 resolve；已清理完成时 `complete`/`cleanup` 幂等。
10. **状态机**：见下方「任务状态机」图。`completed` 为终态（仅可重试清理）；旧轮次或终态/待确认任务的残留 Execution 会在调度/对账时被取消；手动重试单个 Execution 仅限当前轮次且任务未结束/未待确认。
11. **打点（Telemetry）**：`GET /api/tasks/:id/telemetry`（也随任务详情与 SSE snapshot 返回）。`TaskTelemetryView` 包含 `computedAt`、`currentRound`、`totalRounds`、`supplementCount`、`rerunCount`、`firstReportAt`、`confirmedAt`、`totalSeconds`、`elapsedSeconds`、`timeToFirstReportSeconds`、`timeToConfirmSeconds`、`currentRoundSeconds`、`cleanupStatus`、`cleanupAttempts`、`cleanupErrors`、`reportCount`、`eventCounts`、`roundStats[]`（每轮状态 `superseded`/当前状态、起止/报告/完成时间、耗时、执行统计、尝试次数、补充次数、`rerunTriggered`、`reportId`、`generatedBy`）、`marks[]`（按时间排序的关键事件，排除 `task.telemetry` 自身噪声事件）。在 `start`、`rerun`、报告生成、`complete`、清理成功/失败、`cancel` 等节点刷新，`complete`/清理结束时额外发出 `task.telemetry` 事件并持久化到 `tasks.telemetry_json`；`marks` 包含 `task.supplement_added`、`task.rerun_requested`、`task.rerun_started`、`task.awaiting_confirmation`、`task.confirmed`、`task.resources_cleaned` / `task.cleanup_failed` 等打点。

### 任务状态机

```mermaid
stateDiagram-v2
    [*] --> draft: 创建任务

    draft --> planning: start / 启动
    cancelled --> planning: start / 重新启动
    planning --> running: 创建 Execution
    running --> waiting_for_user: 执行等待人工
    waiting_for_user --> running: 继续执行

    running --> aggregating: 分析完成，排队 Summary
    waiting_for_user --> aggregating: 分析完成，排队 Summary
    running --> awaiting_confirmation: 生成报告
    waiting_for_user --> awaiting_confirmation: 生成报告
    aggregating --> awaiting_confirmation: Summary 或确定性报告

    awaiting_confirmation --> planning: rerun / 补充信息或重跑
    failed --> planning: rerun / 无补充重跑或补充信息
    awaiting_confirmation --> completed: complete / 确认并清理
    completed --> completed: cleanup / 重试清理

    draft --> cancelled: cancel
    planning --> cancelled: cancel
    running --> cancelled: cancel
    waiting_for_user --> cancelled: cancel
    aggregating --> cancelled: cancel
    awaiting_confirmation --> cancelled: cancel
    cancelled --> cancelled: PATCH 编辑，保持取消状态

    running --> failed: 所有分析失败
    waiting_for_user --> failed: 所有分析失败
    aggregating --> failed: 报告生成失败

    note right of cancelled
      已取消任务可编辑；
      start 重新启动：
      未启动过按第 1 轮，
      已启动过保留历史执行/报告
      并进入 currentRound + 1 新一轮
    end note
```

- `draft` 可取消，取消后仍从未启动，`start` 按第 1 轮启动。
- 已启动过的 `cancelled` 任务通过 `start` 重启时，发出 `task.rerun_requested` → `task.rerun_started` 事件并递增 `rerunCount`。
- `queued` 为历史遗留状态标签，当前任务流程未使用。
- `failed` 只能通过 `rerun` 重新运行（可带补充信息/附件，也可不提供任何补充直接重跑，适合环境问题导致的失败），不能 `complete`；`completed` 仅可重试清理。

### 多轮报告与数据兼容

- 数据库启动时幂等迁移：通过 `PRAGMA table_info` + `ALTER TABLE ADD COLUMN` 为旧库补齐 `tasks`（`current_round`、`supplement_count`、`rerun_count`、`first_report_at`、`confirmed_at`、`confirmed_by`、`cleanup_json`、`telemetry_json`、`occurred_at`、`rom_version`、`execution_timeout_seconds`）与 `executions.round` 列，并新建 `report_revisions (UNIQUE(task_id, round))`，从旧 `reports` 回填第 1 轮记录。旧任务（无清理/打点/元数据记录）读取为 `cleanup.status=not_started`、`telemetry=null`、`occurredAt/romVersion/executionTimeoutSeconds=null`（旧任务再次编辑保存前需补齐问题发生时间点），前端对 `completed` 且清理未完成的历史任务提供“重试清理”。
- 报告查询：`GET /api/tasks/:id/report` 返回当前（最新）轮次报告；`GET /api/tasks/:id/report?round=N` 返回指定轮次（非法 `round` 400，不存在 404）；`GET /api/tasks/:id/reports` 返回 `{ reports, reportHistory }`（均按轮次升序）。前端报告 Tab 可在轮次间切换并标记“历史轮次（只读）”或“当前最新轮次”。

### 接入自定义交互式 Agent（如 `codeagent`）

平台不限定只能使用内置 Agent：任何交互式 CLI（接受终端粘贴 prompt，并能按 Prompt 约定把结构化 JSON 写入 `${output}/result.json`，例如基于 Claude Code 的内部 Agent `codeagent`）只需在 `platform.config.json` 的 `agents` 中追加一项即可：

```json
"agents": {
  "opencode": { "displayName": "OpenCode", "command": "opencode", "args": [] },
  "codeagent": {
    "displayName": "CodeAgent",
    "command": "codeagent",
    "args": ["--dangerously-skip-permissions"]
  }
}
```

- 可选把 `defaultAgent` 改为 `"codeagent"`，或在 `POST /api/tasks/:id/start` / `rerun` 请求体传 `{"agent_type": "codeagent"}`；前端启动/重跑下拉框自动读取 `config.agents` 显示 `displayName`。
- 机器能力探测会自动把 `command` 追加到探测命令；远端需确保 `codeagent` 位于 HC 非交互 shell 的 PATH（如 `~/.local/bin`，或已加入探测脚本补充的 fnm/nvm/volta/bun/mise 目录）。也可在机器管理页手动添加 `agentTypes`。
- 自定义 Agent 使用通用交互式适配器：模板名 `ip-<role>-<slug(agentType)>`（如 `ip-log-codeagent`），与 `opencode`/`claude` 互不覆盖；沿用“HC 模板启动 → 失败回退直启 + 延迟粘贴 prompt”的流程、统一 Prompt（含多轮补充信息与上一轮报告）以及 `result.json` 校验/重试/归档/清理/打点逻辑。`args` 中可传跳过权限确认等参数（交互式 CLI 首次在陌生目录运行可能需要信任/授权确认）。
- `npm run install-templates` 会为 `config.agents` 中每个 Agent 生成独立的 `ip-<role>-<agent>.md` 模板。
- 暂不支持一次性非交互命令（如 `agent -p "<prompt>"` 后立即退出）；这类 Agent 需要扩展适配器以在启动参数或文件中传入 prompt。

### 用户注册与账号规则

- 默认开放自助注册（`allowRegistration` 默认 `true`，写入 `platform.config.json` / 示例配置；可用 `PLATFORM_ALLOW_REGISTRATION=0` 或配置 `false` 关闭）。
- 登录页启动时调用公开接口 `GET /api/auth/config` 获取 `{ allowRegistration, version }`：开放注册时显示“注册账号”Tab（用户名、显示名称可选、密码、确认密码），关闭时隐藏注册 Tab 并提示联系管理员；Tab 切换会清空表单与错误提示。
- 前端与后端规则一致：用户名 3–32 位字母/数字/下划线/点/连字符（`^[A-Za-z0-9_.-]{3,32}$`）；密码 8–128 位，注册需两次输入一致；显示名称去除首尾空白后最多 64 个字符，留空时使用用户名作为显示名。管理员创建用户（`POST /api/users`）执行相同的用户名/密码/显示名称校验。
- 注册接口 `POST /api/auth/register` 校验失败返回 400，关闭注册返回 403，用户名已存在（含并发唯一约束冲突）返回 409，同一 IP 10 分钟内超过 10 次注册请求返回 429。
- 注册成功创建 `default` 租户下的 `member` 角色账号，写入 `auth.register` 审计，并自动登录签发 `HttpOnly` 会话 Cookie（同时记录 `auth.login`）；成员无法访问 `/api/users` 等管理员接口（403），且只能看到自己创建的任务。
- 所有已登录用户（包括普通成员）都可点击顶栏“修改密码”修改自己的密码（`POST /api/auth/change-password`，提交 `{ currentPassword, newPassword }`）：需校验当前密码，新密码符合 8–128 位且不能与当前密码相同；修改后保留当前会话、失效其他会话，审计 `auth.change_password` 仅记录 `passwordChanged: true` 与 `revokedSessions`，不记录明文密码。
- 管理员可在「用户管理」页面点击“修改密码”（或调用 `PATCH /api/users/:id` 传入 `{ password }`，需符合 8–128 位规则）重置任意同租户用户密码：新密码使用 scrypt 重新加盐哈希存储；目标用户现有会话立即失效（管理员修改自己密码时保留当前会话）；审计 `user.update` 仅记录 `passwordChanged: true` 与 `revokedSessions` 数量，不记录明文密码。
- 可在 `platform.config.json` 的 `defaultUsers` 中批量配置默认账号（`username` / `password` / `displayName` 可选 / `role` 可选，默认 `member`）。服务启动时对不存在的用户名按配置创建账号并哈希存储密码；已存在的账号（包括用户已自助修改过密码、被管理员重置过密码或已修改显示名/角色的账号）不会被覆盖或重置，始终以数据库中现有账号为准。无效条目（用户名格式错误、密码不足 8 位、显示名超长等）会记录告警并跳过，不影响其他账号创建；日志与审计不输出明文密码。
- 管理员可在「仓库与用户配置」页面（`#/config`，菜单仅管理员可见；页面内含“仓库管理（供用户选择代码仓）”与“默认用户”两块）在线配置 `repositoryOptions` 与 `defaultUsers`，也可调用管理员专用接口 `GET/PUT /api/admin/config`（普通成员访问返回 403）：
  - 仓库选项：每项 `{ url, branches }`，URL 复用任务仓库协议校验（`https`/`ssh`/`git`/`file` 或 `git@host:path`），重复 URL 返回 400，分支去空白并去重；保存后立即更新内存配置并反映到 `/api/auth/me` 的 `repositoryOptions`，新建/编辑任务页下拉立即生效（无需重启）。
  - 默认用户：每项 `{ username, password?, displayName?, role? }`，校验用户名 3–32 位、密码 8–128 位、显示名 ≤64、角色 `member`/`admin`，重复用户名返回 400；保存后立即尝试创建尚不存在的账号并返回 `seed: { created, skipped }`。已有账号（含已改密/被重置密码/修改资料）不会被覆盖或重置；新增条目必须填写密码，编辑已有条目时密码留空表示保持 `platform.config.json` 中的原密码。接口响应、页面与审计（`config.update`）均不回显或记录明文密码。
  - 保存会原子写回 `platform.config.json`（保留其他配置字段）并更新内存配置；删除默认用户条目不会删除已创建的账号。

### Agent 状态

- Agent 状态仅来自 HC 事件中的 OSC 7501 或可靠结构化接口，否则为 `unknown`；**禁止**从终端屏幕文本推测 Agent 状态。
- Task 状态、Execution 状态、Agent 状态是三类独立状态，分别存储在 tasks / executions / agent_sessions。

### 终端访问与接管

- 默认只读（observe）。只读观察不会向远端终端输入或调整其尺寸；平台创建的 Agent 终端初始尺寸为 `120x30`（避免 HC 默认 `200x120` 无头尺寸在只读观察时超出弹窗可视区域），前端在观察模式下保持远端终端行列尺寸以忠实渲染，并按弹窗宽度等比缩放、超出高度时支持滚动和自动跟随最新输出，因此无需接管即可实时预览当前终端内容。
- 显式接管才可输入：`POST /api/agent-sessions/:id/attach`（`control: true`）或 `/takeover`，获取单控制者租约（默认 120s），失败返回 409；接管后可将终端调整为当前查看器尺寸。
- WebSocket：`/api/agent-sessions/:id/stream?cols&rows&control=1`（cookie、`Authorization: Bearer` 或 `?token=` 鉴权）。控制者每 `leaseMs/3` 续约；租约失效以 4001 关闭。二进制输入仅控制者可用（≤256KB），文本控制消息支持 `resize` / `focus` / `key` / `close` / `detach` / `ping`。
- 所有接管、输入、断开写入审计日志；每个 viewer 使用独立 HC Attach 连接。

## 5. API 概览

公开：`GET /api/health`、`GET /api/auth/config`（`{ allowRegistration, version }`）、`POST /api/auth/login`、`POST /api/auth/register`（仅 `allowRegistration=true`，成功 201 + 会话 Cookie；非法输入 400、关闭 403、重名 409、同一 IP 超过 10 次/10 分钟 429）。

需要登录（Cookie `platform_session` 或 Bearer token）：

- 账号：`POST /api/auth/logout`、`GET /api/auth/me`、`POST /api/auth/change-password`（任意登录用户修改自己的密码，`{ currentPassword, newPassword }`）、`GET/POST /api/users`、`PATCH /api/users/:id`（可更新 `enabled` / `role` / `displayName` / `password`，密码 8–128 位）
- 管理员平台配置（仅管理员）：`GET /api/admin/config`、`PUT /api/admin/config`（`{ repositoryOptions, defaultUsers }`；GET 返回不含密码的 `defaultUsers`，PUT 保存并立即生效、立即创建缺失默认账号，响应含 `{ config, seed }`）
- 任务：`GET/POST /api/tasks`、`GET/PATCH /api/tasks/:id`、`POST /api/tasks/:id/start|cancel|rerun|complete|cleanup`、`GET /api/tasks/:id/executions|events|report|reports|telemetry`、`GET /api/tasks/:id/stream`（SSE）
- Execution：`GET /api/executions/:id`、`POST /api/executions/:id/retry|cancel|message`、`GET /api/executions/:id/events|output`
- 附件：`POST /api/attachments`、`GET /api/attachments/:id`、`GET /api/attachments/:id/download`、`DELETE /api/attachments/:id`
- 机器：`GET /api/machines`、`POST /api/machines`（管理员添加远端机器，`{ name?, target?, via?, session?, temporary? }`；`target` 与 `via` 二选一，`via` 必须带 `name`）、`GET /api/machines/:id`、`POST /api/machines/refresh`、`POST /api/machines/:id/refresh`、`PATCH /api/machines/:id`、`DELETE /api/machines/:id`（管理员移除远端机器；本机、仍有活跃执行或存在未完成清理任务时拒绝）
- Agent Session：`GET /api/agent-sessions/:id`、`POST /api/agent-sessions/:id/attach|takeover|heartbeat|detach`、WS `/api/agent-sessions/:id/stream`
- 运维（仅管理员）：`GET /api/audit`、`GET /api/alerts`、`POST /api/alerts/:id/resolve`、`GET /api/metrics`、`GET/POST /api/backups`、`GET /api/hc/status`
- 全局事件：`GET /api/events`（SSE）

任务 SSE 首帧为 `snapshot` 事件，后续事件名：`task.updated`、`task.event`、`execution.updated`、`execution.event`、`report.generated`、`session.updated`、`heartbeat`。前端同时使用轮询兜底。

常用返回结构：

- `POST /api/tasks` → `{ task, task_id, id, created }`（`task` 含 `occurredAt`、`romVersion`、`executionTimeoutSeconds`）
- `GET /api/tasks/:id` 及 start/cancel/rerun/complete/cleanup → `{ task, executions, report, reportHistory, events, telemetry }`（`report` 为当前最新轮次报告，`reportHistory` 为全部轮次，`telemetry` 为实时计算的打点；`task.cleanup` 为清理结果）
- `POST /api/tasks/:id/rerun` → 同上结构（新轮次已创建，状态 `running`）
- `POST /api/tasks/:id/complete` → 同上结构（`task.status=completed`、`task.confirmedAt/confirmedBy`、`task.cleanup` 为本次清理结果；清理失败时仍返回 200 且 `cleanup.status=failed`，可重试）
- `GET /api/tasks/:id/report?round=N` → `{ report }`；`GET /api/tasks/:id/reports` → `{ reports, reportHistory }`；`GET /api/tasks/:id/telemetry` → `{ telemetry }`
- `POST /api/attachments` → `{ attachment, id }`
- `GET /api/auth/me` → `{ user, config }`（`config` 含 `repositoryOptions` 供任务页下拉选择仓库/分支、`defaultExecutionTimeoutSec` 供任务页显示默认执行时长）；`GET /api/auth/config` → `{ allowRegistration, version }`；`POST /api/auth/register` → `{ user, token, expiresAt }`
- `GET /api/admin/config` → `{ config: { repositoryOptions, defaultUsers } }`（`defaultUsers` 仅含 `username`/`displayName`/`role`/`hasPassword`）；`PUT /api/admin/config` → `{ config, seed: { created, skipped } }`

多轮/完成接口的常见错误码：`rerun` 非 `awaiting_confirmation`/`failed` 或附件被其他任务占用 → 409，附件未通过扫描 → 400（无补充内容时直接按无补充重跑处理）；`complete` 非 `awaiting_confirmation` 或仍有活跃 Execution → 409；`cleanup` 非 `completed` → 409。`rerun`/`complete`/`cleanup` 均校验任务访问权限并写入审计（`task.rerun`、`task.complete`、`task.cleanup`）。

## 6. 权限、安全与多租户

- 多租户：用户、任务、审计等均带 `tenantId`；默认单租户 `default`。
- 机器管理（`#/machines`）：管理员可在页面点击“添加机器”，通过 `hc machine add` 接入远端机器——支持填写 SSH 目标（`user@host[:port]` 或 `~/.ssh/config` Host），或选择“自定义命令（via）”（例如 `wsl.exe -d Ubuntu -e sh -c`，此时必须填写机器名称）；可选填写目标机器上的 HC session、标记临时机器。SSH 模式页面会提示如何放置公钥：在运行 HC 的中心服务器生成/查看 SSH 公钥，再通过 `ssh-copy-id` 或手动追加到目标机器的 `~/.ssh/authorized_keys`，验证免密登录后再填写目标；平台不保存 SSH 登录凭据，HC 直接使用中心服务器现有的 SSH 配置与密钥。添加成功后平台立即落库并探测 OS/home/node/git/sh/各 Agent 能力，失败信息记录在“最近健康检查”；页面还支持移除远端机器（`DELETE /api/machines/:id`，会调用 `hc machine rm` 让 HC 忘记该机器，但不会终止远端正在运行的终端；本机、仍有活跃执行或存在未完成清理任务的机器不可移除）。
- 角色：`admin` 与 `member`。同租户内管理员可见全部任务与机器管理/用户管理/仓库与用户配置/审计/告警/备份/HC 状态/指标；普通成员仅可见自己的任务并可使用任务、附件、终端（只读/接管自己的任务）；`rerun`/`complete`/`cleanup` 同样仅任务创建者或管理员可调用。平台配置保存写回 `platform.config.json` 并记录 `config.update` 审计，响应与审计均不包含默认用户明文密码。
- 多轮补充附件与普通附件走同一套安全校验（扫描、大小、哈希寻址、不可执行/zip 条目与内容校验拒绝），只能绑定一个任务，`rerun` 会拒绝已被其他任务占用的附件。
- 密码使用 scrypt 加盐哈希；密码长度 8–128 位（注册、管理员创建用户与管理员修改密码统一校验）；管理员修改密码后目标用户现有会话失效（修改自己密码时保留当前会话），审计不记录明文；会话 token 仅以哈希存库，Cookie 为 `HttpOnly`、`SameSite=Lax`；登录失败按 `IP|用户名` 限制 10 次/5 分钟，注册按 IP 限制 10 次/10 分钟。
- 附件以不可信输入处理：扫描拒绝可执行内容、脚本 shebang、危险扩展名/MIME、zip 路径穿越/符号链接/加密/非法条目与可执行内容；zip 压缩包由平台在上传时完整校验、运行 Agent 前安全预解压到每个 Execution 的独立只读 `input/<attachmentId>/extracted/` 目录（原始 zip 保留，解压目录和文件清单登记在 manifest 与 Prompt 中），不执行压缩包内容；下载强制 `Content-Disposition: attachment` 与 `X-Content-Type-Options: nosniff`。
- 每个 Execution 使用独立远端 UUID 目录，仓库 URL/分支/commit 做参数校验（最多 10 个仓库，拒绝重复条目与 option-like 输入），每次 attempt 的仓库检出目录独立。
- 所有输入（终端控制、消息）有大小限制并审计；Terminal 默认只读、单控制者租约。
- HC 版本与方法基线：`verify:hc` 生成 `hc-schema.json`；服务端启动与周期检查会对比 `hcExpectedVersion` 与基线方法列表，不一致产生 `hc_compat` 告警。

## 7. 运维、监控与数据生命周期

- **指标**：`GET /api/metrics` 返回任务/Execution 统计、多轮与清理指标（`awaitingConfirmation`、`confirmedTasks`、`totalSupplements`、`totalReruns`、`cleanupFailures`、`cleanupFailedTasks`）、进程内存、HC 连接状态、retention 最近清理摘要、机器、开放告警、备份列表。
- **告警**：维护任务周期检查 HC 连接/兼容性、机器离线/健康错误、执行超时/失败、备份失败等，按 `source + message + open` 去重，恢复后自动 resolve；任务完成后的资源清理失败会创建 `source: "task_cleanup"` 的 warning 告警（消息含任务 ID），重试清理成功后自动 resolve；也可在 `#/ops` 手动解决。
- **超时与重试**：调度器周期检查超时 Execution（kill 终端、记失败、可重试）；重试前检查/清理旧 Terminal，增加 `attempt` 并保留历史。
- **断线恢复**：HC 连接断开后自动重连，重连成功重新订阅事件并同步机器、对账运行中的 Execution（运行中的通过 HC 终端与结果文件重新对账，丢失的标失败/重试）；平台重启后同样执行对账。
- **备份**：启动后若从未备份立即创建一次；之后每 `backupIntervalHours` 备份 SQLite 到 `backupDir`，保留最近 10 个。`POST /api/backups` 可手动触发。备份是 SQLite 在线备份文件（`platform-<timestamp>.db`）。
- **保留策略**：维护任务按小时节流清理超过 `retentionDays` 的任务/Execution 历史、对象（`results/<taskId>`、`snapshots/<taskId>`）及无引用的内容寻址 blob。
- **缓存/残留清理**：
  - 平台数据：停止服务后删除 `data/`（或配置的 `dataDir`/`storageDir`/`backupDir`）。
  - 模板：删除 `%APPDATA%\herdr-core\templates\ip-*.md`（Windows）与 WSL `~/.config/herdr-core/templates/ip-*.md`。
  - 远端工作目录：任务标记完成或重试清理时，平台通过 HC `exec` 删除各机器 `~/.herdr-issue-platform/workspaces/<taskId>`（含该任务所有 Execution 目录与仓库检出）；清理结果（`removed`/`skipped`/`failed`）记录在 `task.cleanup.workspaces` 并展示在概览与“打点”Tab。也可手动删除 `~/.herdr-issue-platform/workspaces/<taskId>`。
  - HC 终端：平台只操作带 `issue_platform=1` 标签且以 `ip-` 开头的终端，不触碰用户已有终端（如 `t1`–`t7`）；标记完成时按任务标签与会话终端地址清理任务终端；如需确认残留可 `hc ls --all --json` 或 `hc ls --all --json --label issue_platform=1 --label task_id=<taskId>` 查看。

## 8. 阶段 0–4 对照

- **阶段 0（环境与契约）**：`verify-hc` 校验 `hc` 版本/hello/方法并生成 `hc-schema.json`；`install-templates` 部署模板；平台启动自动生成配置与种子管理员；机器能力探测（OS、home、node、git、sh、各 Agent 命令）。
- **阶段 1（最小闭环）**：账号登录、任务创建（幂等）、附件上传与扫描、规则 Planner、调度、HC 执行、result.json 校验、确定性报告、前端任务列表/详情/新建。
- **阶段 2（真实 Agent 与 Terminal）**：opencode/claude/shell 适配器、模板与直启回退、Summary Agent 与回退、xterm.js 实时终端（默认只读、显式接管、租约、输入审计）、附件安全扫描与内容寻址存储、Execution 重试与历史。
- **阶段 3（多机与多 Agent 协作）**：远端机器（WSL）探测与调度、能力/并发/全局配额、多仓库 clone/逐仓库 commit 固定与证据、多 Execution 汇总、证据来源/路径/行号/commit 保留、实时事件 SSE 与轮询兜底。
- **阶段 4（生产化）**：多租户与 RBAC、审计日志、配额与超时、HC 兼容基线与告警、断线/重启恢复对账、监控指标与告警、备份与保留策略、用户管理/运维/审计页面。
- **多轮补充与完成清理（增强）**：`awaiting_confirmation` 待确认状态；`rerun` 支持多轮补充文字/附件，也支持失败任务不提供任何补充直接重跑（适合环境问题，保留历史轮次），并保留历史报告与执行记录；`complete` 手动确认并清理终端/租约/远端工作目录（失败可重试并产生/恢复告警）；`report_revisions` 多轮报告与 `report?round=`/`reports` 查询；`telemetry` 打点（耗时、轮次统计、事件计数、marks）与前端“打点”Tab、轮次切换、补充信息弹窗、“无需补充，重新运行”按钮、完成/重试清理操作。

## 9. 验证记录

在当前环境（Windows + Node 24.21 + HC 0.1.23 + WSL + opencode 2.2.7）已实际通过：

- `npm run typecheck`：通过
- `npm test`：15 个测试文件、113 个用例全部通过（含旧库幂等迁移与报告轮次回填、多轮报告指针保护、当前轮次聚合过滤、补充/重跑/完成/清理/告警恢复/telemetry/审计/指标、`cleanupTaskResources` 终端与工作目录清理、多轮 Prompt 注入、任务元数据（问题发生时间点必填校验、ROM 版本/执行时长校验与更新、Planner 任务级超时覆盖、默认 3600s、Prompt 注入发生时间/ROM/超时上限）、自定义交互式 Agent 模板命名与启动参数、用户注册成功/自动登录/审计/关闭注册/重名/校验/限流、管理员修改密码/权限/弱密码/会话失效/自身会话保留/审计脱敏、普通用户自助修改密码/校验当前密码/会话保留与失效/审计脱敏、机器添加/移除与 HC 错误映射/权限/活跃执行保护、管理员平台配置保存/保留其他字段/默认用户即时创建且不覆盖已有账号/密码不回显/校验错误、只读观察终端布局缩放计算、zip 安全校验与预解压（路径穿越/绝对路径/盘符/Windows 保留名/符号链接/加密/压缩方法/重复与大小写冲突/可执行扩展名与内容/CRC 与大小不一致/条目数与解压总大小/压缩比限制、上传校验与 Prompt 解压清单/禁止重复解压说明））
- `npm run verify:hc`：HC 0.1.23，36 个方法全部存在，事件订阅成功
- `npm run install-templates`：本机与 WSL 各部署 15 个模板
- `npm run smoke`：真实链路通过（含真实本机 `opencode`）
  - 附件上传/ELF 拒绝/任务与 start 幂等/报告与证据/健康检查均通过；9MB 大附件分块写入、远端合并与 SHA-256 校验通过。
  - zip 预解压：`logs.zip` 上传通过中央目录与内容校验并记录 `zip archive validated`；含 `../` 路径穿越的 zip 上传被 400 拒绝；`shell-zip` 任务执行 Prompt 包含 `input/<attachmentId>/extracted` 解压目录、解压文件清单与“不要再次解压”提示，Execution 事件记录 `attachment_extracted`（`fileCount=1`、`dir=input/<attachmentId>/extracted`），完成清理通过。
  - 任务元数据：创建任务缺少 `occurredAt` 返回 400；草稿创建/编辑可持久化 `occurredAt`、`romVersion` 与 `executionTimeoutSeconds`；未指定执行时长时 Execution 使用平台默认 240s（smoke 配置），`shell-large` 指定 420s 后其 Execution 超时为 420s；启动后的 Execution 均按任务级超时规划（重跑复用同一 Planner）。
  - 草稿编辑：旧 `repository` 字段创建自动归一化为 `repositories`，PATCH 支持多仓库全量替换、删除与旧字段兼容，附件解绑/替换、items 替换通过；非草稿 PATCH 返回 409。
  - 状态守卫：草稿调用 `complete`/`rerun`/`cleanup` 均返回 409；`awaiting_confirmation` 调用 `cleanup` 返回 409，非法 `round` 查询分别返回 400/404；`failed` 任务可不带补充信息/附件直接 `rerun` 进入新一轮（不新增补充项、`supplementCount` 不变、`rerunCount` 递增、事件/审计带 `withoutSupplement: true`）。
  - 用户注册：`GET /api/auth/config` 返回 `allowRegistration=true`；弱密码注册 400、重复用户名 409、合法注册 201 并自动登录为 `member`（`/api/auth/me` 校验显示名与角色）、退出后成员密码登录成功；成员访问 `/api/users` 403、任务列表不含管理员任务，访问管理员草稿任务返回 403。
  - 用户密码修改：成员调用 `PATCH /api/users/:id` 改密返回 403；管理员提交弱密码返回 400；管理员重置成员密码后，成员旧会话访问 `/api/auth/me` 返回 401、旧密码登录返回 401、新密码登录成功；审计 `user.update` 含 `passwordChanged=true` 且不含明文密码。
  - 平台配置管理：成员访问 `GET/PUT /api/admin/config` 返回 403；管理员 GET 不返回默认用户密码字段；非法仓库 URL/重复仓库/弱密码新默认用户返回 400；管理员 PUT 后 `platform.config.json` 保留其他字段并写入新配置，`/api/auth/me` 的 `repositoryOptions` 立即更新（管理员与成员均可见），新默认用户可立即登录，已有 `seeduser` 密码未被覆盖，响应与 `config.update` 审计不含明文密码。
  - 普通用户自助修改密码：成员提交错误当前密码或弱新密码返回 400；正确修改后当前会话仍有效、旧密码登录返回 401、新密码登录成功；审计 `auth.change_password` 含 `passwordChanged=true` 且不含明文密码。
  - 机器管理：成员调用 `POST /api/machines` 返回 403；管理员空参数添加返回 400、重复 `hcName` 返回 409、删除本机返回 400。
- 自定义交互式 Agent：单测覆盖 `codeagent` 配置经 `createAdapter` 生成独立模板名（`ip-log-codeagent` 不与 `ip-log-opencode` 冲突）、命令行/参数与模板 Markdown 使用自定义 `command`/`args`，以及异常 agent key 的模板名 slug 化。
  - 多轮真实执行（WSL `shell`）：第 1 轮完成进入 `awaiting_confirmation`（`reportHistory` 1 条、`telemetry` 正常、`cleanup=not_started`）；上传新附件并 `POST /rerun` 后 `currentRound=2`、`supplementCount=1`、`rerunCount=1`，补充条目与附件关联，事件顺序 `task.supplement_added` → `task.rerun_requested` → `task.rerun_started`，审计 `task.rerun`；第 2 轮执行 Prompt 持久化且包含第 2 轮说明、补充文本、补充附件与“上一轮报告（第 1 轮）”，第 1 轮 Prompt 不包含这些内容；第 2 轮报告与历史报告并存（`GET /report?round=1|2`、`GET /reports`），第 1 轮报告 id/摘要保持不变；`telemetry` 的 `roundStats` 第 1 轮为 `superseded`+`rerunTriggered=true`、第 2 轮为 `awaiting_confirmation`，事件计数与 marks 正确。
  - 标记完成与清理（WSL `shell`）：`POST /complete` 返回 `status=completed`、`confirmedAt/confirmedBy`、`cleanup.status=completed`、`attempts=1`、`errors=[]`；实际检查 `~/.herdr-issue-platform/workspaces/<taskId>` 已从 WSL 删除（`removed`）；对照所有 Execution 的 `terminalAddress` 确认 HC 中已不存在平台终端且按 `issue_platform=1 + task_id` 标签查询为空（未触碰用户终端）；报告/证据与对象存储中的终端输出快照在清理后仍可读取；`complete`/`cleanup` 幂等，完成后 `rerun` 返回 409；审计包含 `task.rerun`/`task.complete`/`task.cleanup`（`completed`），无残留 `task_cleanup` 开放告警，metrics 新指标正确（`confirmedTasks/totalSupplements/totalReruns/cleanupFailures/cleanupFailedTasks` 等）。
  - 多仓库真实执行（WSL `shell`）：两个本地 git 仓库（各自固定 commit）通过 `file://` clone，`code` 与 `validation` Execution 均在 `workspace/repos/attempt-<attempt>/repo-1|repo-2` 检出；报告 `repositories` 含两个仓库及解析后的 commit，并生成两条 `source: "repository"` 证据；完成清理后工作目录已删除。
  - 本机 `opencode` 任务：模板启动因 HC 的 PATH 缺少 `sh` 失败后自动回退直启，约 18s 产出结构化 `result.json`，进入 `awaiting_confirmation`，报告 `generatedBy=deterministic`，证据含终端快照、result.json、附件行号；完成清理通过。
  - WSL `shell` 任务：约 3s 完成；`shell-large` 约 3s；`shell-multirepo` 约 6s。

## 10. 故障排查

- **HC 未连接 / `verify:hc` 失败**：确认 `hc` 在 PATH（或配置 `hcPath`），`hc server status` 正常；必要时 `hc server start`。
- **模板启动失败 `spawn_failed: cannot start "sh"`**：本地 Windows HC core 的 PATH 通常没有 `sh`（Git 的 `sh.exe` 不在其 PATH）。平台会自动回退为直接启动 Agent 命令（`launchMode=direct`），不影响执行；远端 Linux/WSL 使用模板。可考虑把 `C:\Program Files\Git\bin` 加入 HC core 启动环境以启用模板。
- **opencode 任务长时间 running / 无结果**：opencode TUI 不会自动退出且不报告 OSC 7501，平台以轮询 `${output}/result.json` 且校验通过作为完成条件。请确认本机 opencode 已配置可用的模型/登录凭据，且 prompt 要求将结果写到 manifest 指定的 `result.json` 路径；超时后 Execution 失败并按 `maxAttempts` 重试。
- **添加机器时 SSH 需要密码**：平台不提供密码输入框，也不会把密码写入数据库或审计日志；HC 的 `machine add` / `machine login` 在非交互 RPC 调用中无法响应密码提示（`--via` 也要求命令不交互）。推荐先配置 SSH 公钥登录：在运行 HC 的中心服务器上用 `ssh-keygen -t ed25519` 生成（或查看已有）公钥，通过 `ssh-copy-id -i ~/.ssh/id_ed25519.pub user@host` 或手动把 `~/.ssh/id_ed25519.pub` 追加到目标机器的 `~/.ssh/authorized_keys`，用 `ssh -o BatchMode=yes user@host true` 验证免密登录后，再在添加机器页面填写该目标（或写入 `~/.ssh/config` 的 Host 别名）。添加机器弹窗的 SSH 模式也会展示上述公钥放置步骤。若目标只能用密码，可在运行 HC 的机器上创建权限受限的包装脚本（Linux/WSL：`sshpass -f ~/.config/hc-ssh/vps.pass ssh -o StrictHostKeyChecking=accept-new user@host`，密码文件权限 `600`；Windows 可用 `plink.exe -batch -pw ... user@host` 或通过 WSL 调用上述脚本），然后用“自定义命令（via）”填写该包装脚本命令（需填写机器名称）。不要把明文密码直接写进 `via`：它可能出现在 HC 配置、进程参数或日志中。
- **机器可用 Agent 为 `none`**：`#/machines` 查看能力探测结果；确认 Agent 命令在 HC 执行环境的 PATH 中（`hc exec pwsh ... Get-Command opencode` 或 `hc exec --on wsl sh -c 'command -v git sh python3'`），然后点“刷新”/“探测全部机器”。HC 远端 `exec` 启动的是非交互 shell，不会加载 `~/.bashrc`；平台探测脚本已自动补充 fnm（`~/.local/share/fnm/aliases/default/bin` 等）、nvm、volta、bun、mise、`~/.local/bin` 等常见目录，并在远端执行时使用探测到的 Agent 绝对路径启动，因此通过 fnm/nvm 安装的 `node`/`opencode` 无需手工修改 HC 的 PATH。若使用其他安装位置，请将其 bin 目录加入远端非交互 shell 的 PATH 或 `~/.local/bin` 后重新探测。
- **摘要报告为 deterministic 而非 summary-agent**：Summary Agent 失败/超时/未配置可用 Agent 时自动回退，这是预期行为；`#/ops` 或 Execution 事件中可查看 summary 执行错误。
- **Windows 上前端构建 / Vitest 报 Rollup 原生二进制被 Application Control 拦截**：
  - 前端构建使用 `scripts/build-web.mjs`（esbuild），不依赖 Rollup 原生 `.node`；`vite dev` 仍可用。
  - Vitest 依赖 Vite→Rollup；根 `package.json` 通过 npm alias 使用 `@rollup/wasm-node`（`"rollup": "npm:@rollup/wasm-node@^4.71.1"`）绕过原生二进制限制。
- **无法自助注册 / 登录页没有注册入口**：确认 `platform.config.json` 中 `allowRegistration` 为 `true`（默认即 `true`；环境变量 `PLATFORM_ALLOW_REGISTRATION` 会覆盖配置，设为 `0` 可关闭），并访问 `GET /api/auth/config` 确认返回 `allowRegistration: true`；关闭时由管理员在「用户管理」页面创建账号。
- **注册返回 429**：同一 IP 在 10 分钟内最多 10 次注册请求（含校验失败/重名等尝试），请等待窗口过期后重试。
- **端口占用**：修改 `platform.config.json` 的 `port` 或设置 `PLATFORM_PORT`。
- **冒烟脚本**：`npm run smoke` 会清空 `.smoke/` 并使用端口 8791；如 opencode 不可用可 `SMOKE_OPENCODE=0 npm run smoke`。冒烟完成后服务进程会被终止，但 `.smoke/` 下的任务 JSON 与日志保留用于排查。
