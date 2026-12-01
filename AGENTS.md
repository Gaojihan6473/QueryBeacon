# 认知信标（QueryBeacon）项目开发与协作规范

## 1. 核心基准与双向同步（Single Source of Truth）
- **功能与体验基准：** `querybeacon_prd.md`（产品理念、用户旅程、交互与键位、功能模块、验收指标）
- **技术与架构基准：** `querybeacon_trd.md`（Tauri v2 / Rust 架构、三级上下文采集、SQLite Schema、状态机、分期路线）
- **开发前强制对齐：** 实现任何功能、交互、数据模型或系统能力前，先查阅上述两份文档对应章节及当前版本阶段（`v0.1` / `v0.2` / `v0.3`）；若实现受阻需调整方案，须先说明权衡再修改。
- **双向同步（DoD）：** 任何代码提交或功能变更必须同步维护文档——功能/键位/指标变更同步改 `querybeacon_prd.md`；技术选型/Schema/状态机/采集或 AI 策略/目录/阶段变更同步改 `querybeacon_trd.md`。

## 2. 开发与质量门禁命令（Commands First）
> 统一使用 `pnpm` 管理前端依赖，禁止混用 `npm` 或 `yarn`；修改哪一侧代码，必须跑通对应侧全部门禁命令。

- **前端（`src/`）：**
  - 安装与启动：`pnpm install` / `pnpm tauri dev`
  - 类型检查：`pnpm tsc --noEmit`（零类型错误）
- **Rust 后端（`src-tauri/`）：**
  - 格式校验：`cargo fmt --all --check`
  - 静态检查：`cargo clippy --all-targets -- -D warnings`（零警告）
  - 单元测试：`cargo test`
- **桌面快捷方式 Release 更新与真机冒烟（每次改动必执行）：**
  - 用户日常通过桌面快捷方式（指向 `src-tauri/target/release/querybeacon.exe`）启动应用；**每次代码改动并通过门禁后，必须先结束旧 `querybeacon.exe` 进程再运行 `pnpm build:desktop`（即 `pnpm tauri build --no-bundle`）同步更新 Release 可执行文件**，**严禁裸跑 `cargo build --release`**（否则缺少生产资源协议，双击桌面快捷方式会报 `127.0.0.1 拒绝连接`）。
  - **交付前真机冒烟门禁：** 涉及窗口生命周期、IPC 或核心 UI 改动时，`pnpm build:desktop` 后必须运行 `pnpm test:smoke`（隔离数据目录启动真实 Release 并经 WebView2 CDP 断言无死锁、无白屏、零 Console/JS 异常），全部通过后方可交付。
  - **记录详情回归**适用于改动记录切换、正文或批注编辑时。用[现有冒烟用例](scripts/smoke-desktop.mjs)覆盖「待批阅」和「全部记录」从左侧连续点选的路径，检查右侧恰好有一份正文和一份批注，内容均属于选中记录。覆盖点回以及编辑后立即切走，确认草稿写回原记录。断言失败时保留原操作路径，沿该路径定位。
  - 更新图标时，所有多分辨率 ICO 帧须统一由 ≥768px 完整母版导出并逐帧反解视觉验收，更新桌面快捷方式时须使用新版本 `.ico` 路径以绕过 Windows 图标缓存。
- **同步到 GitHub 时交付当前版本。** 优先用 GitHub CLI（`gh`），核对远端目标分支包含本次交付提交。应用代码或发布配置有变更时，从本次提交重新构建并发布对应版本的 Windows 安装包。上传前校验包内 EXE 版本及 SHA-256 并跑真机冒烟。发布后验证公开下载的 SHA-256 和首页入口。只有文档改动时同步源码即可。打包与验证命令见 [TRD](querybeacon_trd.md) 的「Windows 预发布交付」。

## 3. 三级权限边界（Always / Ask First / Never）
- **Always（必须做）：**
  - 改动完成后运行对应侧质量门禁命令；自动运行 `pnpm build:desktop` 同步更新桌面快捷方式对应的 Release 可执行文件；变更 `#[tauri::command]` 时同步更新前端 TypeScript 类型契约；同步维护 PRD/TRD。
- **Ask First（先确认再做）：**
  - 新增 Cargo 或 npm 外部依赖；变更 SQLite 表结构（Schema）；调整 `src-tauri/capabilities/` 权限或 CSP；提前实现非当前版本阶段（`v0.1` / `v0.2` / `v0.3`）的功能。
- **Never（严禁）：**
  - 前端出现 `any` 类型；Rust 非测试代码中滥用 `.unwrap()` / `.expect()` 导致静默崩溃；
  - 将 API Key、Authorization Header 或用户屏幕上下文正文写入日志；通过删除或跳过测试让构建通过。

## 4. Tauri v2 架构分层与 IPC 契约
- **职责硬隔离：** React 层仅负责 UI 渲染、轻量交互状态与动效；所有 Win32/WinRT 调用、SQLite 读写、LLM 请求、凭据托管与本地 Markdown 导出**一律收敛在 Rust 后端**。
- **IPC 集中收口：** 禁止在 UI 组件中散写裸 `invoke()`，所有命令调用统一封装在 `src/shared/ipc.ts`（或专用 Hook）中，并与 Rust `serde` 结构体严格保持字段对齐。
- **权限显式声明：** 新增窗口或 Tauri 插件时，同步在 `src-tauri/capabilities/` 显式声明所需最小权限，不得随意削弱 `tauri.conf.json` 默认 CSP。
- **UI 语义与动效一致：** 同类交互元素（如上下文胶囊、可折叠预览）须共享同一套状态语义与过渡动效，严禁混用数据态与展开态高亮；新增第 3 类同类形态或大改时，收敛为共用原语与联合类型状态机。

## 5. Windows 原生开发避坑铁律
- **`WH_KEYBOARD_LL` 回调零阻塞：** 仅允许极简原子状态机判定 + 无锁 Channel 投递，严禁任何 I/O、锁等待或复杂内存分配。
- **边缘探测禁挂鼠标钩子：** 边缘热区坚持低频 `GetCursorPos` 轮询，严禁改用 `WH_MOUSE_LL`。
- **句柄与内存严格 RAII：** L2 离线 OCR 临时位图及 Win32 `HDC`/`HBITMAP` 等句柄必须随作用域立即销毁，严防常驻内存泄漏突破 50MB 红线。
- **禁止主线程直接建窗：** Windows WebView2 严禁在同步 `#[tauri::command]`、系统托盘回调或 `run_on_main_thread` 中直接调用 `WebviewWindowBuilder::build()`，必须经由 `async fn` + `tauri::async_runtime::spawn` 创建，杜绝主线程重入死锁导致窗口永久白屏。
- **透明浮窗禁双向重定位闪烁：** Windows 透明 WebView2 窗口在常规交互（附带/移除附件、展开/收起预览）期间严禁触发“改高 + 移动顶边 `y` + 内部居中”的 `SetWindowPos`，须在显示前一次性预留所需透明高度或采用顶部锚定单向生长。
- **零副作用现场恢复：** L1 无损剪贴板探测须在毫秒级完整还原原剪贴板内容；输入窗关闭须精准调用 `SetForegroundWindow(prev_hwnd)` 归还焦点。

## 6. 不可突破的项目红线与规则维护
- **绝不在本工具内做同步多轮聊天界面**（即刻追问一律走 `Shift+Enter` 逃生舱单向抛射至外部 AI）。
- **绝不做后台全时录屏或持续轮询监控**（所有视口文本与现场采集严格限定在用户主动触发的那一瞬间）。
- **API Key 严禁明文落盘**（统一交由 Windows Credential Manager 托管）。
- **坚持 Local-First 与极低常驻开销**（静默常驻内存 < 50MB、CPU < 0.5%）。
- **规则精简原则：** 根 `AGENTS.md` 始终控制在 100 行以内；后续若单模块（如 `src-tauri/`）规则变复杂，在对应子目录新增局部 `AGENTS.md` 拆解。
