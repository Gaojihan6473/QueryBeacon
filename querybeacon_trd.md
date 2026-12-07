# 认知信标（QueryBeacon）技术需求文档（TRD）

| 属性 | 说明 |
| :--- | :--- |
| **当前基线版本** | `v0.2.6`（Windows 10 `19041+` / Windows 11 x64） |
| **文档定位** | 系统架构、底层实现契约、数据模型、非功能红线与发布流程的唯一技术基准 |
| **配套文档** | 产品规格见 [querybeacon_prd.md](querybeacon_prd.md)；核心理念见 [querybeacon_philosophy.md](querybeacon_philosophy.md) |

---

## 1. 架构总纲与技术栈

### 1.1 核心工程原则
1. **Local-First（零服务端依赖）：** 采集、队列调度、存储与导出全部本地完成，仅推演与可选语音转写直连用户自配凭据（BYOK）；离线照常 3 秒入队，恢复联网自动补算。
2. **极致常驻轻量：** 静默常驻内存 `< 50MB`（Working Set）、CPU `< 0.5%`；主面板按需创建、关闭即销毁 WebView2 实例。
3. **职责硬隔离：** React 层仅承担 UI 渲染与轻量状态；所有 Win32/UIA、SQLite 读写、LLM/语音网络请求、系统凭据托管与本地文件 I/O 一律收敛在 Rust 后端，IPC 统一收口于 `src/shared/ipc.ts`。
4. **零后台侵入：** 拒绝全时录屏、全量录音与全屏轮询；采集严格限定在主动触发瞬间，句柄与临时位图严格 RAII 即用即毁。

### 1.2 技术栈选型（对齐当前仓库依赖）

| 层级 | 选型方案 | 选型理由 |
| :--- | :--- | :--- |
| **桌面容器与后端** | **Tauri v2（Rust）** | 复用 Windows 原生 WebView2，安装包小、静默常驻 ~25–45MB；通过 `windows` crate 零桥接直调 Win32 / UI Automation。 |
| **前端展示层** | **React 18 + TypeScript + Tailwind CSS v4 + lucide-react** | 轻量高效实现多窗口渲染、CSS 过渡与实时 Markdown 预览，零重型动画框架负担。 |
| **异步运行时** | **Tokio** | 单进程内原生驱动异步推演 Worker、亮光闸门、14 天代谢与流式语音 WebSocket。 |
| **本地持久化** | **SQLite（`rusqlite`，WAL 模式）** | 零配置单文件数据库，事务安全，后续 `v0.3` 亦可直接承接内存向量索引。 |
| **凭据安全托管** | **Windows Credential Manager（`keyring`）** | LLM 与语音服务密钥由系统凭据管理器加密托管，绝不明文落盘。 |

> **排除方案：** **Electron**（多透明窗常驻内存 150–250MB+ 且易合成闪烁）；**纯 WPF/WinUI 3**（富文本纸卡、Markdown 预览与未来跨端复用成本过高）。

### 1.3 系统整体架构

```mermaid
flowchart TB
    subgraph UI["桌面展示层（Tauri 多窗口 + 系统托盘）"]
        W0["beacon-splash: 开场引导窗（异步创建 / 用完即毁）"]
        W1["beacon-edge: 右缘停靠耳片窗（常驻置顶 / WS_EX_NOACTIVATE）"]
        W2["beacon-capture: 极速输入气泡窗（预热隐藏 / 呼出 < 50ms）"]
        W3["beacon-review: 主面板窗（按需创建 / 关闭销毁）"]
        Tray["系统托盘: 打开主面板 / 显隐边缘信标 / 退出"]
    end

    subgraph OS["Windows 原生适配层（Rust / Win32 / UIA）"]
        Hotkey["低开销键盘状态机（WH_KEYBOARD_LL 双击右 Alt）"]
        EdgeProbe["低频光标热区轮询（25Hz GetCursorPos）"]
        FocusMgr["窗口焦点管理器（记录 prev_hwnd 并精准归还）"]
        CtxEngine["双通道上下文引擎（L1 选区 / 窗口单帧预缓与裁剪）"]
        Voice["实时语音模块（cpal 采麦 + 讯飞 WSS 流式转写）"]
    end

    subgraph Core["本地核心引擎层（Rust / Tokio）"]
        Queue["异步推演 Worker（指数退避 / 门控 / 原位补算）"]
        Gate["亮光闸门调度器（60s 复核 / 三种提醒模式）"]
        Metabolism["代谢任务（每 30 分钟清理 14 天过期记录）"]
        Exporter["输出器（Markdown 原子直写 + 逃生舱抛射）"]
        Vector["[v0.3 规划] 内存余弦向量引擎（跨时间回声 / 暗礁）"]
    end

    subgraph Data["AI 适配与本地存储层"]
        LLM["OpenAI 兼容 Client（多模态 / JSON Schema 校验）"]
        DB[("SQLite WAL（beacons / analyses / telemetry / settings）")]
        Attach[("本地附件目录（attachments/*.jpg）")]
        Cred[("Windows Credential Manager")]
    end

    Hotkey --> FocusMgr
    EdgeProbe --> FocusMgr
    Tray --> W1
    FocusMgr --> W2
    W2 --> CtxEngine
    W2 --> Voice
    W2 --> Exporter
    W2 --> Queue
    CtxEngine --> Attach
    Queue --> LLM
    LLM --> DB
    Gate --> W1
    W3 <--> DB
    W3 --> Exporter
    Metabolism --> DB
    LLM <--> Cred
    Voice <--> Cred
    Queue -.-> Vector
    Vector -.-> DB
```

---

## 2. 核心工程模块与底层实现契约

### 2.1 窗口生命周期、零卡顿全局触发与透明渲染
* **启动与防主线程死锁：** Tauri 启动时先初始化 SQLite 并注册 `AppState`，进入事件循环后再创建预热 WebView（确保边缘与捕获窗首条 IPC 可读设置）。Windows WebView2 严禁在同步命令、托盘回调或 `run_on_main_thread` 中直接调用 `WebviewWindowBuilder::build()`，新建窗口一律经由 `async fn` + `tauri::async_runtime::spawn` 完成。
* **开场与停靠交接：** `beacon-splash` 的卡片和标志共用 CSS 时间线，抵达右缘后以零起止速度收进半嵌位置。落点以 `beacon-edge` 的实际物理坐标计算，两窗共用标志路径、静默尺寸和颜色，并禁用各自的 DWM 系统显隐动画。`beacon-edge` 在隐藏时提交静默布局和主题，通过 `edge_dock_prepared` 应答。收到 `finish_splash` 后，在同一次主线程回调中经 Tauri 显示边缘窗并隐藏、关闭开场窗。可见性、鼠标穿透和禁止抢焦点统一由 Tauri/Tao 管理，确保首次悬停刷新窗口样式时沿用正确的可见状态。边缘窗绘制首帧后用常规过渡恢复实时状态。系统减少动态效果、已隐身或启动异常走直接交接或原生超时兜底。
* **首帧与主题：** 主面板创建时根据持久化外观设置初始化原生窗口和 WebView2 的画布底色，并将主题模式传给前端首帧。`applyTheme` 在切换主题 token 的一帧内暂停局部 CSS 过渡，使同一窗口内的各区同步改色，随后恢复交互过渡。主题选择串行写入，边缘与记录窗继续由主题事件更新。
* **主面板窗口控制与设置浮层：** `beacon-review` 创建时默认尺寸 `980×640`（最小 `720×520`）、显式开启 `resizable`/`maximizable`/`minimizable`；顶栏最小化、最大化/还原及状态读取统一经由 Rust `#[tauri::command]`（`minimize_review_window` / `toggle_maximize_review_window` / `is_review_window_maximized`）与 `beacon:review-maximized` 事件同步收口至 `src/shared/ipc.ts`，不放宽前端 `capabilities/default.json` 权限；设置页以内嵌居中浮层模态卡形式挂载在主面板之上，不新建第 4 个常驻 WebView 亦不销毁底层阅读现场。
* **DWM 零淡底框保障：** `beacon-edge` 与 `beacon-capture` 为无边框透明窗，启动与显示前调用 `DwmSetWindowAttribute` 显式设置 `DWMWA_BORDER_COLOR = DWMWA_COLOR_NONE` 与 `DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_DONOTROUND`；前端弃用 `backdrop-filter`，采用 100% 不透明实心卡片 + 预留透明阴影衰减边距，彻底消除 Windows 11 1px 系统边框与阴影裁切。
* **边缘热区检测（弃用 `WH_MOUSE_LL`）：** 独立轻量线程以 **25Hz（40ms）** 调用 `GetCursorPos()` 结合屏幕工作区矩形与实际 DPI 缩放倍率判定停靠耳片热区（规避鼠标钩子掉帧与杀软误报）。光标进入时切换穿透态并提前锁定外部 `prev_hwnd`，保活热区精准包覆探出耳片与左侧 `5px` 间距的 `24×24px` 实心轻纸墨主面板圆钮（悬停无文字气泡，点击直达主面板，拖动耳片或展开捕获窗时隐去）；`beacon-edge` 附加 `WS_EX_NOACTIVATE` 防抢焦点（若 WebView2 短暂夺焦则在 L1 抓取前毫秒级恢复 `prev_hwnd`，但主面板自身在前台时不强拉旧外部窗）。
* **键盘双击状态机（右 `Alt`）：** `WH_KEYBOARD_LL` 回调内**零 I/O、零内存分配、零锁等待**，仅维护极简原子状态机判定连续两次 `VK_RMENU` 松开间隔 `< 300ms` 且期间无其他键按下，通过无锁 Channel 投递信号后立即 `CallNextHookEx`。
* **托盘显隐与双态 1:1 拖拽：** 托盘右键切换「隐藏 / 显示边缘信标」直接隐去 `beacon-edge` 并暂停边缘热区（保留双击右 `Alt`）。收起态与展开态拖动均基于前端 Pointer Capture + Rust `GetCursorPos()` / `SetWindowPos()` 物理像素 1:1 原子移动，规避高 DPI 漂移与 Aero Snap 误最大化；展开态靠近右缘 `48px` 时磁吸联动并持久化 `edge_anchor_y_ratio`。
* **草稿暂存、空闲收回与焦点归还：** `beacon-capture` 预热驻留；失焦或连续 10 秒无动作（拖拽/录音/提交期暂停）时收起并在内存暂存未发草稿 3 分钟；`Esc` / 提交 / 逃生舱清空草稿，播放 `165ms` 收回动效后隐藏并同步调用 `SetForegroundWindow(prev_hwnd)` 归还焦点。

### 2.2 双通道上下文采集与零副作用剪贴板恢复
目标总耗时 `< 150ms`（L1 `< 40ms`、单帧预缓 `< 80ms`），全部在唤起瞬间于后台工作线程执行：

1. **前置元数据与隐私拦截：** 读取 `prev_hwnd`、`GetWindowTextW()`、`QueryFullProcessImageNameW()`；命中黑名单立即中止提取并标记 `privacy_blocked`；前台为 Chrome/Edge/Firefox 时经 UIA 尽力探针读取地址栏 URL 存为 `source_anchor`。
2. **L1 精确选区提取：**
   * 在独立 COM MTA 工作线程上，经 UIA 从焦点控件向上最多探查 12 层并核对窗口根节点归属，调用 `IUIAutomationTextPattern::GetSelection` 读取非空选区；失败则尝试读取鼠标位置选区；均无果且来源仍在前台时，遍历同一窗口内至多 8 个可见文档控件（覆盖浏览器及内嵌文档桌面应用），仅在预算内且所有非空结果一致时采用；结果截断至 1500 字符。
   * UIA 未取得选区时，仅在来源仍前台且剪贴板格式可完整备份时模拟 `Ctrl+C`：内存复制受支持的文本、富文本及 Chromium 自定义 MIME / 来源元数据（备份上限 4 MiB）；遇 OLE 管理格式在独立 STA 等候至多 65ms 备份可独立复制的内存块；重取剪贴板锁核对序列号与所有者后注入复制，最多轮询 100ms 等待新内容并在同一次锁内读取 Unicode 文本与恢复快照；若剪贴板易主或检测到实体 `C` 键则放弃写回；遇位图、文件剪切或未知格式时跳过自动复制。
3. **按需当前画面预缓与裁剪（替代已废弃的 L2 OCR）：**
   * 非隐私外部窗唤起时，工作线程以 `PrintWindow(PW_RENDERFULLCONTENT)`（黑帧回退屏幕 `BitBlt`）抓一帧并立即 RAII 销毁全部 GDI 句柄，缩放至长边 ≤ 1280px 压为 JPEG（质量 82，约 60–180KB）暂存于 `CaptureScreenshotState::staged_window`；未显式附带前绝不落盘或上传；
   * 展开预览内框选裁剪按归一化矩形调用 `crop_capture_screenshot`；提交时原子写入 `<data_dir>/attachments/<uuid>.jpg` 并记录相对路径至 `beacons.image_path`；启动时清理孤儿附件，14 天归档保留图片支持恢复，删除记录延至 5 秒撤销期满再物理删除。
4. **选区/画面预览零闪烁动效：** 有选区时 Rust 在显示 `beacon-capture` 前一次性预留最多 104 逻辑像素（96px 滚动区 + 8px 间距），经 `beacon:capture-opened` 通知前端；展开/收起在已预留原生窗内由 CSS Grid `210ms` 过渡完成，杜绝透明 WebView2 双向 `SetWindowPos` 闪烁；画面胶囊以左边缘为锚点执行 `170ms` 入场过渡，遵循系统“减少动态效果”设置。

### 2.3 实时语音转写管线
* 模块位于 `src-tauri/src/voice/`：独立 `cpal` 线程按需采麦并重采样为 16kHz 单声道 `pcm_s16le` 每 40ms 分帧，经 `tokio-tungstenite` 连接科大讯飞实时转写大模型（`wss://office-api-ast-dx.iflyaisol.com/ast/communicate/v1`，HMAC-SHA1 鉴权），硬限制单次 60 秒；
* `voice_app_id` 存入设置 JSON，`APIKey` / `APISecret` 托管于 Windows Credential Manager；状态与文本经 `beacon:voice-state` / `beacon:voice-transcript` 事件实时推送至捕获窗，停止/超时/关闭瞬间发送结束帧并立即销毁音频流。

### 2.4 主面板编辑、标签与状态一致性
* **空态位置：** `RecordsTabView` 的空工作台、草稿、分组、搜索和废纸篓共用 `.qb-drawer-empty-state`，通过上下 `32px / 56px` 内边距将内容居中点上移 `12px`。
* **统一双翼抽屉工作台（A2 前后场金线分区）：** 移除原独立 `ReviewTabView` 与顶栏 Tab 导航，主窗口直达 `RecordsTabView` 的 `2C × C1-B` 双翼工作台（左主翼自适应 `flex-1` 通栏搜索 + 轻量 `+ 写草稿` 按钮 + 双列/单列纸卡流，右翼固定 `312px` `DrawerGroupRail` 单滚动容器 + `scrollbar-gutter: stable` 确保上下 0px 右侧齐平，居中 `640px` `DrawerDetailModal` 暖纸详情浮笺，底部 100% 留白）。右翼以 `.qb-drawer-gold-divider` 渐隐暖金细线切分上方前场「草稿」（A2 眉标 + `.is-draft-loose` 微散暖白活页纸叠，对应 `cluster_id IS NULL AND status IN ('queued','processing','ready','failed')`）与下方后场「抽屉」（第一摞「未分组」100% 复用中性素纸叠，对应 `cluster_id IS NULL AND status IN ('archived','expired','exported','escalated')`，往下为自定义彩色纸叠）。`beacon-review` 建窗显式调用 `.disable_drag_drop_handler()` 解除 Windows WebView2 文件拖放 `IDropTarget` 劫持以启用原生 HTML5 卡片/分组跨区拖拽（含搜索态向 0 命中分组拖入），前端同步拦截外部 `Files` 拖入防误导航。
* **逐条未读高亮与提醒契约（零 Schema 变更）：** `RecordsTabView` 接收 `list_all_records` 返回的全部非废纸篓记录，通过 `resolveRecordBucket` 互斥划分为前场 `draft`、抽屉 `unfiled` 与自定义分组 `number`。复用 `beacons.reviewed_at` 持久化“是否已点开查看”状态：新捕获进入草稿区的活跃记录初始 `reviewed_at = NULL`（`escalated` 与原地 `create_blank_draft` 初始即写入 `reviewed_at`），前端 `isUnreadDraftRecord` 对此类卡片呈现淡暖纸高亮（`data-unread="true"`，无渐变、无角标圆点）；`mark_beacon_viewed(beacon_id)`、`move_beacon_to_group(beacon_id, group_id)`（移入分组或抽屉「未分组」并置 `status = 'archived'`）与 `move_beacon_to_draft(beacon_id)`（从抽屉移回前场草稿、续期 14 天且不误亮未读灯）统一收口于 `src/shared/ipc.ts` 并触发 `reveal_gate` 重算。`reveal_gate` 统计 `status = 'ready' AND cluster_id IS NULL AND reviewed_at IS NULL`（按立即 / 延迟 N 小时 / 固定时段三模式门控）。
* **精简卡片与详情浮笺：** 卡片底脚移除 `已导出` 外显印记（详情浮笺仍保留 `已导出笔记 ↗` 打开入口）；抽屉「未分组」中 `status = 'expired'` 的沉降记录在底脚轻显 `自然沉降`；详情浮笺顶栏保持极简（仅展示创建时间、上下翻页与关闭，无分组下拉），底部操作栏原地支持 `整理中 / 重新整理 / 生成线索`。跨区与分组 IPC 收口于 `src/shared/ipc.ts`。`create_drawer_group`、`delete_drawer_group`、`move_beacon_to_group` 与 `move_beacon_to_draft` 维护记录归属、状态与人工覆盖锁。删除分组将组内记录退回抽屉「未分组」（`archived`）。
* **整组拖拽换序：** `DrawerGroupRail` 在拖起时测量原始行距，以相对布局定位的 `top` 过渡展示占位与让位，保持纸叠的布局绘制路径。列表内松手时保留正在运行的过渡，待到位后在同一次渲染里移除预览偏移并换序，通过 `reorder_drawer_groups` 保存。取消拖拽时将预览目标设回原位。落位后等待指针再次移动才恢复悬停反馈，换序期间沿用分组焦点样式。系统开启减少动态效果时直接更新位置。换序只更新排序值，组内记录的 `cluster_id` 保持原值。
* **密钥设置显示：** `SettingsTabView` 在状态行显示 IPC 返回的已保存 API Key 尾号。密码输入框显示替换提示，输入新值后按现有设置流程保存。
* **切换隔离与自动保存：** 待批阅与全部记录均以记录 `id` 作为详情组件 React `key`，切换时旧详情提交本条草稿。正文（`save_beacon_text`）与批注（`save_user_note`）共用 650ms 防抖串行自动保存（IME 组字期暂停）；导出、补词重算或关闭主面板前等待已提交保存落盘。
* **切换与刷新首帧：** 记录列表在渲染时解析有效选中项及详情，提交画面前重置详情滚动位置。数据刷新保留上次成功结果，只有最新请求才替换画面；主面板首屏与设置浮层的加载提示延迟 `180ms` 出现，避免本地快速返回时闪现加载文案。设置浮层使用一层淡入，分组切换从各分组顶部显示。
* **截图详情首帧：** 现场贴条依据记录的 `imagePath` 首帧预留 `108×64` 缩略图位置，并从同一元数据推导现场类型和来源标题。WebView2 解码成功后只更新占位框内的图片，忽略已经切离的记录请求。主面板内存最多缓存最近三张小图的 data URL，单项最多 524,288 个字符，用于切回记录时直接显示。
* **Markdown 实时预览：** 单一原生 `textarea` 保持整篇选区/撤销/IME 体验，通过镜像行高定位当前行显示源码，其余行由 React 渲染安全 Markdown 子集（HTML 与图片语法按纯文本显示，HTTP(S) 链接仅在点击时经 IPC 打开）。
* **详情复制：** `DrawerDetailModal` 用 `formatRecordForMarkdownCopy` 将记录原话、捕获现场及批注格式化为 Markdown，经既有 `copy_text_to_clipboard` 写入剪贴板。格式化输入仅依赖原始记录字段，插旗记录的标题也使用原始现场。
* **本地关键词筛选：** `RecordsTabView` 的工作台和废纸篓共用 `matchesSearchFilter`，在已载入的记录上执行忽略大小写的多词子串匹配。分组 ID 用于统计工作台命中分布和组内筛选，分组名称不进入关键词匹配。
* **标签治理：** `save_beacon_tags` 执行清洗归一化（去前导 `#`、去重、单条限长 20 字、用户上限 8 个、AI 上限 4 个）并写入 `beacons.custom_tags_json`；查询以 `COALESCE(b.custom_tags_json, a.topic_tags_json)` 输出；标签浮层经 React Portal 挂载至根层并自适应上下翻转，搜索芯片命中时播放 `qbSearchFlash` 淡琥珀描边提示。
* **删除 5 秒事务撤销：** `delete_beacon` 在单事务内快照主记录与全部 `beacon_analyses` 版本至内存并级联删除，5 秒内 `undo_delete_beacon` 原 ID 事务恢复（原为 `processing` 则回置 `queued` 并唤醒 Worker）；撤销提示到期前 `240ms` 启动透明度渐隐。

### 2.5 AI 推理管线、本地闭环与外部出口
* **统一协议与多模态降级：** `LlmClient` 适配任意 OpenAI 兼容 `/v1/chat/completions` 端点（含本地 Ollama）；`MessageContent` 采用 `#[serde(untagged)]` 枚举（无图序列化为纯文本，有图时仅 `user` 角色发送 `text + image_url`）；遇 `400/422` 判定模型不支持视觉时，有文字则降级纯文本重试，纯图零字则静默转 `ready` 待切换视觉模型后补算。
* **模型预设与结构化约束：** `src/windows/review/helpers.ts` 按厂商/模型维护多端点预设，新配置默认 DeepSeek `deepseek-flash`（直连关闭思考模式）；直连 OpenAI GPT-5/6 探测用 `max_completion_tokens` 且省略采样温度；优先 `response_format: json_schema`，不支持则退回 Prompt 约束 + 严格 `serde_json` 校验；`PerspectiveKind` 支持 6 类现行视角并向下兼容 `challenge | history | mvp` 及 `#[serde(other)]` 兜底；网络失败按 `10s / 30s / 2m / 10m` 指数退避重试，解析失败最多重试 2 次。
* **识趣门控与成本防线：** 单次选区硬截断 ≤ 1500 字符；Prompt 含备忘/行动速记门控与历史标签词表（非废纸篓 Top 20 高频标签 + 本地相似历史记录补漏标签，仅传标签词不外发原文），输出采用 `reusedTags` / `newTags` 先复用再新建并向下兼容 `topicTags`；支持「手动按需生成 AI 线索」开关与每日推演软上限。
* **无 API Key 本地闭环与原位补算：** 未配置有效云端凭据且非本地端点时，`submit_beacon` 直接以 `status = 'ready'` 入库，详情与导出通过 `LEFT JOIN` 完整运作；补填凭据后 Worker 先清空 `queued`，空闲时对仍在 `ready` 且缺分析的记录调用 `attach_analysis_preserving_status` 原位补算（不篡改用户已改状态，遇 401/403 暂停而不将本地记录标为 `failed`）。
* **逃生舱与本地导出：** 逃生舱将原话与保留选区写入剪贴板，优先以 URL Query（编码 ≤ 2000 字符）打开目标 AI，否则打开首页并提示粘贴；`MarkdownExporter` 先写 `.tmp` 再原子重命名，输出标准 YAML Frontmatter 并同步图片至 `assets/<uuid>.jpg`。

---

## 3. 数据模型与状态机

### 3.1 SQLite WAL 表结构（当前迁移版本：`v5`）

> 通过 `schema_migrations` 增量演进：`v1` 建 4 张核心表，`v2` 增 `user_note`、`pending_hint` 与过期索引，`v3` 增 `custom_tags_json`，`v4` 增 `touched_at`、`exported_at`、`exported_path`、`trashed_at`、`pre_trash_status` 与废纸篓索引，`v5` 新增 `drawer_groups` 表、`beacons.group_locked` 列与 `idx_beacons_cluster` 索引（复用 `beacons.cluster_id` 存储抽屉分组归属；`settings` 表复用 `last_review_opened_at` 键记录看过即熄灯时间戳）。`v0.3` 向量与聚类表延迟至对应阶段再迁移引入。

```sql
-- 1. 核心信标记录表（当前生效：migration v1–v5 完整列）
CREATE TABLE beacons (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    uuid             TEXT NOT NULL UNIQUE,
    raw_input        TEXT NOT NULL,          -- 用户输入；空回车为 ""，单符号为 "?"/"!"/"~"
    input_mode       TEXT NOT NULL,          -- 'text' | 'zero_flag' | 'symbol_flag'
    context_source   TEXT NOT NULL,          -- 'L1_selection' | 'stripped' | 'privacy_blocked' | 'none'
    context_text     TEXT,                   -- 脱敏/截断后的 L1 选区（<= 1500 字符）
    image_path       TEXT,                   -- 相对路径 attachments/<uuid>.jpg（不存 BLOB）
    source_app       TEXT NOT NULL,          -- 进程名，如 msedge.exe
    source_title     TEXT NOT NULL,          -- 窗口标题
    source_anchor    TEXT,                   -- 浏览器 URL 或来源锚点
    status           TEXT NOT NULL,          -- 见 3.2 状态机（9 态枚举，含 trashed）
    discard_reason   TEXT,                   -- 'low_value' | 'context_drift' | NULL
    cluster_id       INTEGER,                -- v5 起复用为抽屉分组 ID（drawer_groups.id，NULL 表示未归类）
    group_locked     INTEGER NOT NULL DEFAULT 0, -- v5: 人工移动/叠建/退回未归类锁，供后续自动归类避让
    user_note        TEXT,                   -- v2: 用户 Markdown 手动批注
    pending_hint     TEXT,                   -- v2: 原地补词重算暂存提示
    custom_tags_json TEXT,                   -- v3: 用户手工标签 JSON（NULL 时沿用 AI 标签）
    created_at       INTEGER NOT NULL,       -- Unix 毫秒时间戳
    touched_at       INTEGER,                -- v4: 最近活跃时间（编辑正文/批注/标签/补词/恢复刷新，续期 14 天）
    analyzed_at      INTEGER,
    reviewed_at      INTEGER,
    expires_at       INTEGER NOT NULL,       -- touched_at + 14 天（久未翻动静默滑进抽屉）
    exported_at      INTEGER,                -- v4: 最近导出本地 Markdown 时间戳（独立外部导出印记）
    exported_path    TEXT,                   -- v4: 最近导出的本地 Markdown 路径
    trashed_at       INTEGER,                -- v4: 移入废纸篓时间戳（满 30 天自动物理清理）
    pre_trash_status TEXT                    -- v4: 移入废纸篓前的原状态（供撤销还原回原位）
);
CREATE INDEX idx_beacons_status_created ON beacons(status, created_at);
CREATE INDEX idx_beacons_status_expires ON beacons(status, expires_at);
CREATE INDEX idx_beacons_status_trashed ON beacons(status, trashed_at);
CREATE INDEX idx_beacons_cluster ON beacons(cluster_id);

-- 1.5 抽屉分组表（v5）
CREATE TABLE drawer_groups (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    palette     TEXT NOT NULL DEFAULT 'amber', -- 'amber' | 'slate' | 'sage' | 'ivory' | 'rose'
    sort_order  INTEGER NOT NULL DEFAULT 0, -- 拖拽换序持久化顺序（升序，与 settings.drawer_unfiled_sort_order 共用同一抽屉序列；新建分组自动取 MIN-1 置顶）
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);

-- 2. AI 推演版本表（支持补词重算保留多版本）
CREATE TABLE beacon_analyses (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    beacon_id           INTEGER NOT NULL REFERENCES beacons(id) ON DELETE CASCADE,
    version             INTEGER NOT NULL DEFAULT 1,
    user_hint           TEXT,
    restored_question   TEXT NOT NULL,
    hook_sentence       TEXT NOT NULL,
    core_insights_json  TEXT NOT NULL,
    modules_json        TEXT NOT NULL,
    topic_tags_json     TEXT NOT NULL,
    model_used          TEXT NOT NULL,
    total_tokens        INTEGER DEFAULT 0,
    created_at          INTEGER NOT NULL
);
CREATE INDEX idx_analyses_beacon_ver ON beacon_analyses(beacon_id, version DESC);

-- 3. 本地自观测埋点表（纯本地，不上传）
CREATE TABLE telemetry_events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    event_name   TEXT NOT NULL,
    duration_ms  INTEGER,
    payload_json TEXT,
    created_at   INTEGER NOT NULL
);
CREATE INDEX idx_telemetry_event_time ON telemetry_events(event_name, created_at);

-- 4. 非敏感配置表（JSON 键值）
CREATE TABLE settings (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
);
```

### 3.2 信标生命周期状态机（对齐真实 `BeaconStatus` 9 态）

```mermaid
stateDiagram-v2
    [*] --> queued : "Enter 提交（自动 AI 推演开启）"
    [*] --> ready : "Enter 提交（无 API Key / 手动模式）或原地「+ 新草稿」"
    [*] --> escalated : "Shift+Enter 逃生舱单向抛射"

    queued --> processing : "Worker 领取任务"
    processing --> ready : "推演成功（受亮光闸门控制外显）"
    processing --> queued : "网络异常指数退避重试"
    processing --> failed : "连续失败或额度熔断"
    failed --> queued : "用户手动重试"

    ready --> ready : "编辑正文/批注/标签刷新 touched_at 并续期 14 天"
    ready --> exported : "导出 Markdown 笔记（记录 exported_at/exported_path 并收进抽屉）"
    ready --> archived : "收进抽屉（或按 R 标记理解有误）"
    ready --> expired : "连续 14 天未编辑自动静默滑进抽屉"

    archived --> ready : "在抽屉点「移回草稿」"
    expired --> ready : "在抽屉点「移回草稿」"
    exported --> ready : "在抽屉点「移回草稿」（保留已导出印记）"

    ready --> trashed : "免弹窗「扔进废纸篓」"
    archived --> trashed : "免弹窗「扔进废纸篓」"
    exported --> trashed : "免弹窗「扔进废纸篓」"
    expired --> trashed : "免弹窗「扔进废纸篓」"
    trashed --> ready : "在废纸篓点「捡回草稿」或撤销恢复"
    trashed --> [*] : "彻底清除 / 清空纸篓 / 满 30 天自动物理清理"
```

### 3.3 亮光闸门与代谢调度
* **亮光闸门（`reveal_gate.rs` · 逐条点开查看即熄灯）：** 每 60 秒复核一次，并在启动、草稿变更、点开查看、跨区拖入抽屉与保存设置时立即重算；统计 `status = 'ready' AND cluster_id IS NULL AND reviewed_at IS NULL` 的前场未浏览新草稿。仅打开主面板不再全局熄灯，当用户逐条点开浏览、在浮笺翻页经过或将其拖入抽屉/扔进废纸篓直至未浏览新草稿清零时，微光与微点自动熄灭：
  1. **固定时段：** 按本地时间判定（默认 `12:00–13:30`、`18:00–23:00`，支持跨午夜）；
  2. **记录后延迟：** 比较 `created_at <= now - delay`（默认 5 小时，范围 1–24 小时），整理晚于到期则在整理完成瞬间亮灯；
  3. **整理完成即提醒：** 兼容旧版 `alwaysReveal` 回退逻辑。
* **14 天草稿自然沉降与 30 天废纸篓清理（`metabolism.rs`）：** 应用启动即跑并每 30 分钟扫描，将 `status = 'ready' AND cluster_id IS NULL AND expires_at <= now` 的前场草稿静默转为 `expired`（自动滑入下方抽屉「未分组」，不影响自定义分组内记录），同时物理清理 `trashed_at <= now - 30 天` 的废稿及其本地截图附件。

---

## 4. 非功能性红线（性能、隐私、可观测性）

### 4.1 性能与资源红线
| 指标项 | 硬性目标 | 工程保障手段 |
| :--- | :--- | :--- |
| **静默常驻内存** | `< 50 MB`（Working Set） | 主面板用完销毁；GDI 位图与音频流严格 RAII 释放 |
| **静默 CPU 占用** | `< 0.5%` | 25Hz 坐标轮询；无全屏检测、无后台 OCR/录屏 |
| **捕获窗呼出延迟** | `< 50 ms` | `beacon-capture` 预热驻留，仅切可见性与坐标 |
| **上下文采集耗时** | L1 `< 40 ms`；单帧 `< 80 ms` | 工作线程并行执行，不阻塞 UI 线程 |
| **焦点归还延迟** | `< 30 ms` | 收起即同步 `SetForegroundWindow(prev_hwnd)` |

### 4.2 安全与隐私红线
1. **零明文密钥与零正文日志：** API Key 与讯飞密钥仅存 Windows Credential Manager；日志严禁输出 Authorization Header、鉴权签名 URL 或用户上下文正文。
2. **按需采集、即用即毁：** 预缓画面未附带绝不落盘或上传；麦克风音频流仅在录音期存活并即时销毁。
3. **透明可剥离：** 自动捕获的上下文在提交前全部以胶囊明示并支持一键剔除，支持敏感进程与标题黑名单。

### 4.3 本地指标自观测
收口于居中设置浮层「使用统计 → 运行诊断」（数据仅存本地 `telemetry_events`）：展示平均记录用时、窗口响应速度（P95 呼出延迟）、附带选区比例、直接问 AI 比例（`> 30%` 警戒）、AI 理解有误率、存为笔记比例及累计 Token 估算。

---

## 5. Windows 预发布交付

* **本机开发同步：** 每次改动通过门禁后，结束旧 `querybeacon.exe` 进程再运行 `pnpm build:desktop`（即 `pnpm tauri build --no-bundle`）更新桌面快捷方式指向的 Release 可执行文件；**严禁裸跑 `cargo build --release`**。
* **安装包构建：** 向 GitHub 同步且应用代码或发布配置有变更时，确认远端目标分支包含本次提交，对齐 Git 标签、应用版本和安装包文件名，在 Windows 从该发布提交运行 `pnpm tauri build` 获取 x64 NSIS 安装包。
  * 若 Tauri 下载打包工具超时，通过 `gh` 获取对应版本官方 NSIS 工具和插件并核对 Tauri 源码校验值，经 `bundle.useLocalToolsDir` 复用 `src-tauri/target/.tauri/` 缓存后运行 `pnpm tauri bundle --bundles nsis`。
* **包内校验与真机冒烟：** 从安装包提取 `querybeacon.exe`，核对 Windows 文件版本与 SHA-256 与本次 Release 一致；设置 `QB_SMOKE_EXE` 后在 Windows 交互桌面运行 `pnpm test:smoke`（隔离数据目录启动真实 Release，经 WebView2 CDP 断言无死锁、无白屏、零 Console/JS 异常，并覆盖真实 Windows 控件 L1 选区提取、预览移除及记录切换草稿回归）。
* **开场交接验收：** 使用 `pnpm test:smoke --dock-only --dock-compositor=idle`、`lit` 或 `hovered`，在专用纯色背板上取样 Windows 合成后的右缘像素，检查交接前后轮廓宽度、底色、阴影和短暂空帧。交接后用真实鼠标移入、移出和再次移入，检查原生窗口持续可见且鼠标穿透正常切换。用例只记录取样数值和断言结果。
* **GitHub Release 发布与复核：** 使用 `gh` 创建对应标签预发布，上传安装包与 `SHA256SUMS.txt`；先核对远端附件 SHA-256 再公开发布；发布后复核匿名下载 SHA-256 与 [README.md](README.md) 下载入口。[项目发布页](https://github.com/Gaojihan6473/QueryBeacon/releases)

---

## 6. 演进技术路线（仅列尚未落地的技术增量）

> `v0.1` 至 `v0.2.6` 已落地能力见第 2、3 节当前基线，此处仅规划后续增量（与 [querybeacon_prd.md](querybeacon_prd.md) 第 4 节严格对齐）。

### 6.1 `v0.2` 下阶段工程重心（`L4` 轻转场 + `L3-a` 画面显影）
* **`L4` 同批碎片轻收口与一键转场（第一优先）：** 在主面板支持连续记录多选与手动触发轻汇总命令（复用既有 `LlmClient` 与原话/选区/截图上下文，绝不引入后台录音转写），按模板生成忠于用户原话的追问清单、待确认项或结构化上下文包，一键写入剪贴板并支持事务批量置为 `archived`。
* **`L3-a` 局部画面直觉显影优化：** 在 `prompts.rs` 中针对“仅附带局部裁剪图 + 零字/单符号”分支强化画面异常张力识别，严格控制输出长度。
* **克制边界：** 除高频桌面应用的真实 L1 选区兼容修复外，停止捕获窗与边条的高成本动效内卷；绝不引入重型 SaaS 双向同步或内置聊天/任务引擎。

### 6.2 `v0.3` 长期思维复利与轻生态技术方案（留存验证后按需启用）
* **`L3-b` 本地内存余弦向量检索（KISS 零外部向量库）：** 引入 `beacon_embeddings`（`float32` BLOB）与 `clusters` 迁移表；按个人年沉淀 1,000–5,000 条、1536 维估算内存仅 ~30MB，启动一次性加载至 Rust 内存 `Vec<(i64, Vec<f32>)>` 暴力点积扫描耗时 `< 2ms`，支撑批阅页「跨时间回声」、前 30 天轻共鸣、30–90 天“认知暗礁卡”与周度切片。
* **面向个人 Agent 的本地只读 MCP 轻量出口：** 直读既有 SQLite WAL 与附件路径提供标准只读检索/读取工具，零重型外部集成即可将高保真碎片上下文供给本机编码或工作流 Agent。
* **按需选装项：** 高价值开放疑问的可选异步联网实证查证；`EnumDisplayMonitors` 多屏物理边界自动避让；Notion / 思源笔记 `NoteExporter` 实现；移动端极简入队 Webhook；以及低优先级灯塔/纸卡视觉润色动效。

---

## 7. 实际代码目录结构（对齐 `v0.2.6` 仓库）

```text
QueryBeacon/
├── src-tauri/src/                  # Rust 核心与 Windows 原生适配层
│   ├── main.rs                     # 二进制入口
│   ├── lib.rs                      # 多窗口生命周期、托盘与后台调度装配
│   ├── commands.rs                 # Tauri IPC 命令与 AppState
│   ├── models.rs                   # 前后端共享 serde 契约与标签归一化
│   ├── os/
│   │   ├── hotkey.rs               # WH_KEYBOARD_LL 原子状态机（双击右 Alt）
│   │   ├── edge_probe.rs           # 25Hz 光标热区与锚点探测
│   │   ├── focus.rs                # prev_hwnd 记录与精准焦点归还
│   │   ├── window_chrome.rs        # DWM 去边框与高 DPI 物理像素 1:1 定位/拖动
│   │   └── context/
│   │       ├── l1_selection.rs     # UIA TextPattern 多路径选区采集
│   │       ├── clipboard_probe.rs  # 无损剪贴板快照、自动复制与原位恢复
│   │       ├── ole_clipboard.rs    # 独立 STA 可还原 OLE 格式备份
│   │       └── screenshot.rs       # 窗口单帧预缓与预览内归一化裁剪
│   ├── engine/
│   │   ├── queue.rs                # Tokio 异步推演 Worker、重试与原位补算
│   │   ├── reveal_gate.rs          # 亮光闸门调度器
│   │   └── metabolism.rs           # 14 天自然过期归档调度
│   ├── llm/
│   │   ├── client.rs               # OpenAI 兼容多模态 Client 与降级策略
│   │   └── prompts.rs              # 意图还原、门控、视角 Schema 与标签提示词
│   ├── voice/
│   │   ├── mod.rs                  # 语音会话状态机、60s 上限与事件派发
│   │   ├── audio.rs                # cpal 专用线程采麦与 16kHz PCM 重采样
│   │   └── xfyun.rs                # 科大讯飞实时转写签名与流式解析
│   ├── storage/
│   │   ├── sqlite.rs               # SQLite WAL 迁移（v1–v5）、抽屉分组事务与删除撤销快照
│   │   ├── attachments.rs          # 图片附件原子落盘与孤儿清理
│   │   └── credentials.rs          # Windows Credential Manager 密钥托管
│   └── export/
│       ├── markdown.rs             # 本地 Markdown 原子直写与图片同步
│       └── escape_hatch.rs         # 外部 AI URL/剪贴板单向抛射
└── src/                            # React + TypeScript 多窗口前端
    ├── main.tsx                    # 窗口路由入口
    ├── shared/                     # ipc.ts / types.ts / theme.ts
    ├── styles/                     # tokens.css / global.css
    └── windows/
        ├── SplashWindow.tsx        # 开场引导窗
        ├── EdgeWindow.tsx          # 右缘停靠耳片与微光提示
        ├── CaptureWindow.tsx       # 悬浮捕获气泡、上下文胶囊与语音录音
        ├── ReviewWindow.tsx        # 主面板二段式顶栏容器、窗口控制与设置浮层
        └── review/                 # 草稿、双翼抽屉（DrawerGroupRail / DrawerDetailModal）、详情、批注编辑与设置浮层
```
