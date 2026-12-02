# 认知信标（QueryBeacon）技术需求文档（TRD v1.1）

> **文档定位：** 对应 [querybeacon_prd.md](querybeacon_prd.md)（PRD v2.2）的完整技术架构与工程落地蓝图，涵盖技术选型、系统架构、Windows 底层难题解法、数据模型、非功能性红线及 `v0.1 / v0.2 / v0.3` 分期裁剪策略。
> **适用平台：** `v0.1 / v0.2` 聚焦 **Windows 10（19041+）/ Windows 11 x64** 桌面端；所有技术设计遵循 **Local-First（本地优先）、KISS（克制简单）、零后台隐私侵入** 原则。

---

## 1. 架构总纲与工程原则

1. **Local-First（本地优先，零服务端依赖）：** 核心采集、任务调度、向量检索与存储全部在用户本地完成，仅推演与向量化请求直连用户配置的 LLM API（BYOK 模式）。离线状态下仍可 3 秒无感捕获入队，恢复联网后自动补算。
2. **极低常驻开销（原生级轻量）：** 作为全天常驻屏幕边缘的伴随式工具，静默态内存与 CPU 占用必须克制到“无感知级别”（静默内存 < 50MB、CPU < 0.5%），绝对避免拖慢浏览器、IDE 或全屏应用。
3. **直面 Windows 异构暗礁（双通道极简采集）：** 不假设所有软件都有统一无障碍接口，也不做后台全时录屏或自动视口 OCR；围绕“触发那一瞬间”收敛为 **L1（精确选区）+ 按需当前窗口画面与裁剪（多模态通道）** 两条清晰正交的采集通道，避免 WinRT 语言包依赖与无关文本污染。
4. **先高频闭环后长期复利（分期裁剪）：** `v0.1` 验证最小闭环；`v0.2` 优先打磨开会/编码/阅读的高频捕获提速、托盘右键隐身、同批轻收口与 AI 识趣门控；将向量聚簇、暗礁卡片与重度美学动效后置至 `v0.3` 按留存按需迭代。

---

## 2. 技术栈选型与论证

### 2.1 推荐技术栈：**Tauri v2 + Rust + React/TypeScript**

| 层级 | 选型方案 | 选型理由 |
| :--- | :--- | :--- |
| **桌面容器与原生后端** | **Tauri v2（Rust）** | 复用 Windows 10/11 原生 WebView2 运行时，安装包 < 10MB，静默常驻内存约 **25–45MB**；通过微软官方 `windows` crate 零桥接开销直调 Win32 / UI Automation / WinRT API。 |
| **前端 UI 与动效** | **React 18 + TypeScript + Tailwind CSS + Framer Motion** | 三窗口轻量化渲染（Mica/Acrylic 质感、纸卡堆叠、坍缩动效可控），开发效率远高于纯原生 XAML/WinUI 3。 |
| **异步运行时与调度** | **Tokio + `tokio-cron-scheduler`（或轻量计时器）** | 单进程内原生处理异步推演队列、亮光闸门定时判定与 14 天代谢清理。 |
| **本地持久化存储** | **SQLite（`rusqlite` / `sqlx`，WAL 模式）** | 零配置单文件数据库，配合内存向量暴力扫描即可撑起数万条个人卡片。 |
| **凭证安全存储** | **Windows Credential Manager（`keyring` crate）** | LLM API Key 交由系统凭据管理器 / DPAPI 加密托管，绝不明文落入 SQLite 或 JSON 配置文件。 |

### 2.2 备选方案对比与排除原因
* **Electron（排除）：** 单窗口起步常驻内存 150–250MB，且同时维护透明边条、悬浮输入窗、批阅窗三个独立透明窗口时，资源倍增且极易出现显卡合成闪烁与焦点抢占延迟。
* **C# WPF / WinUI 3（备选保留）：** 仅适合纯原生路线，但富文本纸卡排版、Markdown 预览、跨平台扩展（如未来 macOS/移动端逻辑复用）成本显著高于 Web 前端。

---

## 3. 系统整体架构

系统采用**单 Rust 守护进程 + 按需多 WebView 窗口**架构，三个核心交互面解耦为独立窗口，避免重型卡片视图加载阻塞 3 秒极速捕获：

```mermaid
flowchart TB
    subgraph UI["桌面展示层（Tauri 多窗口 + 系统托盘）"]
        W1["beacon-edge: 2px 光纤边条窗（常驻置顶 / 穿透）"]
        W2["beacon-capture: 极速输入窗（预热隐藏 / 呼出 < 30ms）"]
        W3["beacon-review: 纸卡批阅与看板窗（按需创建销毁）"]
        Tray["系统托盘: 打开主面板 / 隐藏或显示边缘信标 / 退出"]
    end

    subgraph OS["OS 适配与系统交互层（Rust / Win32 / WinRT）"]
        Hotkey["低开销键盘状态机（右 Alt 双击）"]
        EdgeProbe["低频光标热区轮询（25Hz + 多屏边界）"]
        FocusMgr["窗口焦点管理器（记录 prev_hwnd 并归还）"]
        CtxEngine["双通道上下文采集引擎（L1 选区 / 按需画面与裁剪）"]
    end

    subgraph Core["本地核心引擎层（Rust / Tokio）"]
        Queue["异步推演 Worker（指数退避重试 + 熔断）"]
        Gate["亮光闸门调度器（专注期静默锁 + 开灯窗口释放）"]
        Vector["内存向量引擎（余弦相似度 / 暗礁聚类）"]
        Metabolism["代谢任务（14 天冷归档 / 深挖池 5 条事务锁）"]
        Exporter["外部输出器（MD 原子直写 / 逃生舱抛射）"]
    end

    subgraph Data["AI 适配与存储层"]
        LLM["OpenAI 兼容统一 Client（模型分层 + JSON Schema 校验）"]
        DB[("SQLite WAL（beacons / analyses / embeddings / telemetry）")]
        Cred[("Windows Credential Manager（API Key）")]
    end

    Hotkey --> FocusMgr
    EdgeProbe --> FocusMgr
    Tray --> W1
    FocusMgr --> W2
    W2 --> CtxEngine
    W2 --> Exporter
    W2 --> Queue
    CtxEngine --> Queue
    Queue --> LLM
    Queue --> Vector
    LLM --> DB
    Vector --> DB
    Gate --> W1
    W3 <--> DB
    W3 --> Exporter
    Metabolism --> DB
    LLM <--> Cred
```

---

## 4. 核心技术难点的工程解法

### 4.1 难点一：跨软件高保真上下文捕获（目标总耗时 < 150ms）

Windows 上浏览器、PDF 阅读器、IDE、笔记软件接口完全碎片化，严禁后台持续录屏/轮询。所有采集动作**仅在呼出输入框的瞬间触发一次**，按以下瀑布顺序降级：

1. **前置隐私与进程元信息探针：**
   * 调用 `GetForegroundWindow()`、`GetWindowTextW()`、`QueryFullProcessImageNameW()` 获取前台窗口句柄 `prev_hwnd`、窗口标题及进程名。
   * **隐私黑名单拦截：** 若命中预设或用户自定义黑名单（如 `1Password.exe`、`Bitwarden.exe`、`KeePass.exe` 或标题含“隐私/无痕”），立即中止文本与截图自动提取，透明现场胶囊提示 `🔒 隐私进程已跳过抓取`。
   * **URL 尽力探针：** 若前台为 Chrome/Edge/Firefox，尝试通过 UI Automation 查找地址栏控件读取当前 URL 用于构造回跳锚点；失败则降级为仅记录进程名与窗口标题。
2. **L1 选区优先提取（精确通道，目标 < 40ms）：**
   * 两个入口在唤起时固定来源窗口，在独立的 COM MTA 工作线程上采集。UI Automation 从焦点控件向上最多查看 12 层，经窗口根节点确认归属后，用 `IUIAutomationTextPattern::GetSelection` 直接读取非空选区。焦点未取到文本时，尝试从鼠标位置读取同一窗口内覆盖光标的选区。两条路径均无结果且来源仍在前台时，在同一窗口内检查至多 8 个可见文档控件，适用于浏览器与 Antigravity 等内嵌内容的桌面应用。在本次读取预算内完成检查且所有非空结果一致时才采用该选区。合并可用的文本范围并限制在 1500 字符内。捕获窗在采集完成后由主线程显示。
   * 未取得选区时，仅在来源仍处于前台、且剪贴板各格式均可完整备份时模拟 `Ctrl+C`。预先在内存复制受支持的文本、富文本及标记格式，包括 Chromium 网页的自定义 MIME 数据、来源 token 和来源 URL（备份合计上限 4 MiB）。若发现 OLE 管理格式，在独立 STA 上通过 OLE 获取数据对象，最多等候 65 ms。仅备份可独立复制为全局内存块的已知内容格式，允许系统补全标准文本别名。重取剪贴板锁后核对序列号和所有者，再准备所有恢复数据。恢复时写回独立的数据格式，由 Windows 提供默认 OLE 访问。输入注入后最多轮询 100 ms 等待来源进程拥有的新剪贴板内容，允许短暂占用后重试。使用有效的捕获窗口句柄，在同一次剪贴板锁内读取 Unicode 文本并恢复原有格式。如果剪贴板属于其他进程或检测到新的实体 `C` 按键，不写回快照。位图、文件剪切、依赖原应用的对象、未知格式及备份失败时跳过自动复制。
3. **按需附带当前画面与预览内裁剪（多模态通道，已提前落地，替代原 L2 视口 OCR）：**
   * *设计取舍：* 原方案拟在无选区时做局部截屏 + WinRT `OcrEngine` 离线识字；经实测，「L1 精确选区 + 按需窗口画面（支持框选裁剪）」已完全覆盖 PPT、图表、视频与非标准控件场景，且彻底免去了系统 OCR 语言包缺失与光标误抓杂字的隐患，因此**取消 L2 自动视口 OCR 路线**。
   * 呼出捕获窗前锁定非隐私外部前台窗口 `prev_hwnd`，在工作线程通过 `PrintWindow(PW_RENDERFULLCONTENT)`（黑帧回退屏幕 `BitBlt`）抓一帧并立即 RAII 释放全部 GDI 句柄，缩放至长边 ≤ 1280px 压为 JPEG（质量 82，约 60–180KB）暂存 `CaptureScreenshotState::staged_window`；**用户未显式点击「附带画面」或 `Ctrl+V` 贴图前绝不落盘、绝不传给 AI**，取消/提交即释放。
   * 已挂载画面支持在捕获窗展开预览内直接拖框裁剪（按归一化矩形调用 `crop_capture_screenshot`）及还原整图，且与 L1 文字选区完全正交共存、各自独立移除、预览槽互斥手风琴展开。
   * 提交时原子写入 `<data_dir>/attachments/<uuid>.jpg` 并将相对路径存入既有 `beacons.image_path`（不存 SQLite BLOB）；删除记录时保留物理文件至 5 秒撤销期满或被覆盖再删，启动时清理无库引用的孤儿附件，14 天过期归档保留图片以支持恢复；Markdown 导出同步复制到 `assets/<uuid>.jpg`。
   * `LlmClient` 采用 `#[serde(untagged)]` 的 `MessageContent` 枚举（无图时序列化与纯文本一致，有图时仅 `user` 角色发 `text + image_url`）；遇 `400/422` 识别模型不支持视觉时，有文字则自动降级纯文本重试，纯图零字则静默转入 `ready` 留本地查看，切换视觉模型后由原位补算自动补齐。

> **`v0.1` 选区预览与本地来源：** `beacon-capture` 的「已附带选区」胶囊可展开查看实际选区，只有窗口元数据时显示「本地来源」。点击 `×` 清空当前选区和本地来源。SQLite 保留应用名、标题和回跳链接供记录详情与本地 Markdown 使用。后台队列读取用户输入、L1 选区及用户主动补充的重算说明。新捕获的两种 AI 提交路径复用同一套提问构建逻辑，以原话为主，只有保留 L1 选区时才添加选区和相应的指引。

> **选区预览动效：** Rust 在有选区的捕获窗显示前预留最多 104 逻辑像素（96 像素滚动区域和 8 像素间距），通过 `beacon:capture-opened` 通知 WebView，并保留空间至本次捕获结束。无选区时使用常规窗口尺寸。展开和收起均在已预留的原生窗口内完成，CSS Grid 在 210 毫秒内过渡预览高度，原文随之淡入、淡出。系统开启减少动画时，预览直接展开或收起。

---

### 4.2 难点二：零卡顿全局触发、防误触边缘检测与无缝焦点归还

1. **边缘热区检测（弃用鼠标钩子，改用低频轮询）：**
   * **为什么不用 `WH_MOUSE_LL`：** 全局低级鼠标钩子会拦截系统每一次鼠标移动，在 Rust 调试期或 GC/锁竞争瞬间极易导致全局鼠标掉帧，且易触发杀软误报。
   * **工程方案：** 启动独立轻量线程以 **25Hz（40ms 间隔）** 调用 `GetCursorPos()`，结合 `EnumDisplayMonitors()` 缓存的多屏物理边界矩形做纯坐标判定：
     * 仅激活主屏右侧停靠小块动态锚点附近的交互热区（避开右上角窗口关闭按钮与右下角托盘）；
     * 若主屏右侧接有副屏，按设置自动吸附至“主屏左边缘”或“虚拟桌面最右物理边界”；
     * 检测到光标移入停靠小块时仅切换 `beacon-edge` 鼠标穿透态并展示微探/待阅提示胶囊，同时提前锁定当前外部前景窗口 `prev_hwnd`；`beacon-edge` 显式附加 Win32 `WS_EX_NOACTIVATE` 扩展样式，点击时不抢占原窗口焦点（若 WebView2 仍短暂激活本进程，则在抓取 L1 选区前毫秒级临时恢复 `prev_hwnd`；但当主面板 `beacon-review` 自身处于前台时不强拉旧外部窗口）；**绝不因悬停或驻留自动唤醒输入窗**，彻底过滤滚动条拖拽与跨屏划过，展开仅由主动单击或双击右 `Alt` 触发。
2. **键盘单键双击检测（右 `Alt`）：**
   * `WH_KEYBOARD_LL` 回调内**严禁执行任何 I/O、内存分配或锁等待**，仅维护 20 字节以内原子状态机：记录上一次 `VK_RMENU`（右 `Alt`）松开时间戳，若连续两次松开间隔 `< 300ms` 且期间无其他按键按下（防止 `Alt+Tab` / `Alt+F4` 误触发），通过无锁 `mpsc` Channel 向主调度发送呼出信号后立即 `CallNextHookEx`。
3. **边缘信标一键显隐（`v0.2`，替代全屏轮询检测）：**
   * 不做后台全屏状态轮询，而是在系统托盘右键菜单提供**「隐藏边缘信标 / 显示边缘信标」**切换项：点击隐藏后即刻隐藏 `beacon-edge` 并暂停边缘热区唤醒（满足共享屏幕、演示或沉浸工作时零露出诉求），同时保留双击右 `Alt` 键盘入口随时呼出捕获窗，零额外轮询开销与误判。
4. **预热窗口、DWM 零淡底框与双态原生跟手拖动：**
   * **启动顺序：** Tauri 构建应用后，先初始化 SQLite 并注册 `AppState`，随后启动事件循环并创建预热 WebView，使边缘和捕获窗的首个 IPC 请求可以读取设置。开场窗由异步运行时创建，完成后将显示交还给右缘停靠小块。
   * **零淡矩形底框保障：** `beacon-edge` 与 `beacon-capture` 均为无边框透明窗口，但在启动及显示前调用 Win32 `DwmSetWindowAttribute` 显式设置 `DWMWA_BORDER_COLOR = DWMWA_COLOR_NONE` 与 `DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_DONOTROUND`，同时前端移除 `backdrop-filter` 改用 100% 纯不透明实心胶囊卡片并留足透明阴影衰减边距，彻底消除 Windows 11 透明窗 1px 系统边框与阴影裁切矩形框；
   * **右缘气泡连贯展开、草稿暂存、10 秒空闲自动收回与焦点精准归还：** `beacon-capture` 预热驻留内存，收到唤醒信号后按停靠小块最新垂直锚点 `edge_anchor_y_ratio` 原子定位在屏幕右缘并从右缘向左侧播放 `230ms` 气泡展开动效；窗内快捷键（`Enter` / `Shift+Enter` / `Esc`）提升为 `window` 级监听并做好 IME 组合态与按钮焦点防误触兜底；失焦（点窗外）或**展开后连续 10 秒无任何键鼠/输入动作**（拖拽与提交期间暂停计时）自然收起并内存暂存未发草稿 **3 分钟**（再次呼出时自动恢复草稿并挂载最新捕获选区，超时自动失效防串味）；主动按 `Esc`、提交（`Enter`）或逃生舱（`Shift+Enter`）则清空草稿，先播放 `165ms` 丝滑收回动效，随即隐藏窗口、触发右侧停靠小块吸收脉动（仅提交时）并按焦点归属调用 `SetForegroundWindow(prev_hwnd)` 将焦点无缝归还；
   * **高 DPI 零漂移双态拖拽：** 收起态小块与展开态气泡均基于前端 Pointer Capture + Rust `GetCursorPos()` / `SetWindowPos()` 物理像素 1:1 原子移动（规避 Windows Aero Snap 误最大化与高 DPI 坐标漂移）；收起态锁定右缘上下滑动并持久化 `edge_anchor_y_ratio`，展开态支持全工作区自由拖拽并在靠近右缘 `48px` 时磁吸联动更新停靠高度。

---

### 4.3 难点三：外部 AI 单向抛射与主力笔记入库（务实生态适配）

1. **逃生舱单向抛射（`Shift+Enter`）：**
   * 考虑到各 AI 平台接口差异，采用“**URL 直达优先 + 剪贴板强兜底**”策略：
     * `v0.1` 将用户原话与保留的 L1 选区组装为提问并写入剪贴板。无选区时仅写入用户原话。空输入且无选区时不启动逃生舱；
     * 若用户选择的默认 AI 支持 URL Query（如配置模板 `https://chatgpt.com/?q={encoded_prompt}`，且编码后长度未超浏览器限制 2000 字符），直接调用系统默认浏览器打开带参链接；
     * 若外部 AI 不支持 URL 自动填充，则打开目标并提示 `已复制提问，按 Ctrl+V 粘贴`。
2. **主力笔记入库（「存为笔记」按钮）：**
   * 抽象统一的 `NoteExporter` trait：
     * **`v0.1` 核心实现（本地 Markdown 目录原子直写）：** 原生适配 Obsidian / Logseq / 任何本地文件夹。写入前先写 `.tmp` 文件再原子重命名，支持“单卡片独立文件”或“按周聚合追加”，并自动写入标准 YAML Frontmatter（含 `beacon_id`、`captured_at`、`source_app`、`source_title`、`source_anchor`、`tags`）。
     * **`v0.3` 生态扩展：** 通过配置 Integration Token 支持 Notion Database API / 思源笔记本地 HTTP API。

---

**`v0.1` Markdown 批注：** 两个批阅入口共用 React 编辑器，使用同一原生 textarea 保持整篇选区、撤销及输入法行为。通过镜像行高定位选区，在其余行用 React 节点渲染 Markdown 子集。预览将 HTML 与图片语法显示为文本，仅在用户主动点击时通过既有 IPC 打开 HTTP(S) 链接。自动保存通过原有 `save_user_note` 写入 `beacons.user_note`，只将纯空白批注转为空值。导出等待该条目已提交的批注保存完成，单卡和周聚合都以独立段落写入原始批注。

**`v0.1` 编辑正文：** 两个详情入口共用原地 textarea，正文与批注共用自动保存逻辑。停止输入 650 ms、离开编辑区或切换记录时提交，输入法组字期间暂停。Rust 通过 `save_beacon_text` 校验非空并原子更新 `beacons.raw_input` 与 `input_mode`，保留记录状态、现场、批注与已有分析。自动保存改变搜索匹配时，保持正在编辑的详情。前端按记录串行保存，导出、补词重算与通过主面板关闭窗口时等待已提交的保存完成。

「待批阅」与「全部记录」均以记录 ID 为整个详情组件的 React key。切换时旧详情提交本条草稿，新详情读取选中记录的正文、批注和 AI 线索。

### 4.4 难点四：轻量本地语义检索与 AI 管线控制

1. **KISS 本地向量检索（无需独立向量库）：**
   * 个人知识场景下，单用户 1 年累计卡片与导入历史底池通常在 **1,000–5,000 条** 量级。按 1536 维 `f32` 计算，5,000 条向量总内存仅 **~30MB**。
   * **工程方案：** 向量直接以二进制 `BLOB` 存入 SQLite `beacon_embeddings` 表；应用启动时一次性加载到 Rust 内存 `Vec<(i64, Vec<f32>)>` 中。每次新卡片推演或聚簇时，直接在内存做规范化点积（余弦相似度）扫描，5,000 条向量全量检索耗时 **< 2ms**，零外部进程、零索引损坏风险。
2. **AI 管线模型分层与鲁棒性：**
   * **统一 OpenAI 兼容协议层：** 支持任意兼容 `/v1/chat/completions` 与 `/v1/embeddings` 的服务商（OpenAI、DeepSeek、Gemini 兼容端点、OpenRouter 或本地 Ollama）。
   * **v0.1 模型预设：** `src/windows/review/helpers.ts` 按发布公司和模型维护预设，每个模型可绑定多个接入端点及其对应的 API 模型 ID。设置仍保存 Base URL 和模型 ID，可手动编辑。新配置默认使用 DeepSeek `deepseek-flash`。直连 OpenAI GPT-5/6 时探测用 `max_completion_tokens`，推演省略采样温度。直连 DeepSeek Flash 时关闭思考模式。接口拒绝可选 JSON 模式参数时，退回提示词约束，仍校验解析后的输出。
   * **模型分层策略：**
     * `Embedding / 轻量主题归类`：使用低成本高速模型（如 `text-embedding-3-small` 或本地小模型）；
     * `意图还原 + 动态视角推演`：使用强推理模型（支持用户分别配置 Fast / Smart 两档端点）。
   * **结构化输出强约束：** 强制模型通过 `response_format: json_schema`（不支持的兼容模型则通过 System Prompt + 严格 `serde_json` 解析校验）输出固定 JSON 结构（`restored_question`、`hook`、`core_insights`、`modules[]`、`topic_tags`）。`PerspectiveKind` 支持按记录质地弹性匹配 `extend | concept | analogy | action | boundary | mechanism`（同时向下兼容历史记录中的 `challenge | history | mvp`，并通过 `#[serde(other)]` 兜底未知枚举值），提示词要求客观拓展、禁止虚空反驳体与空洞反问句堆砌；解析失败最多重试 2 次；网络异常则保留在 `queued` 状态，由后台 Worker 按指数退避（10s / 30s / 2m / 10m）自动补算。
   * **成本防线：** 单次选区上下文硬截断 ≤ 1,500 字符；`v0.2` 起支持设置「手动按需生成 AI 线索」模式与备忘/行动速记轻量化门控，并辅以每日推演次数软上限防止误操作刷爆 API 额度。

---

## 5. 数据模型与状态机设计

### 5.1 SQLite 核心表结构（WAL 模式）

> **分期迁移说明：** 数据库通过 `schema_migrations` 表按版本增量演进。**`v0.1` 迁移（version = 1）建立 4 张核心表（`beacons`、`beacon_analyses`、`telemetry_events`、`settings`），`version = 2` 增量扩展 `beacons.user_note`（用户手动批注）、`beacons.pending_hint`（原地补词重算提示）与 `idx_beacons_status_expires` 索引**；`beacon_embeddings` 与 `clusters` 推迟至 `v0.3` 迁移时引入。

```sql
-- 1. 核心信标记录表（包含捕获现场与生命周期状态）
CREATE TABLE beacons (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    uuid            TEXT NOT NULL UNIQUE,
    raw_input       TEXT NOT NULL,          -- 用户输入碎片；零字快打为空字符串，单符号为 "?"/"!"/"~"
    input_mode      TEXT NOT NULL,          -- 'text' | 'zero_flag' | 'symbol_flag'
    context_source  TEXT NOT NULL,          -- 'L1_selection' | 'L2_ocr' | 'L3_image' | 'stripped' | 'none'
    context_text    TEXT,                   -- 脱敏/截断后的现场文本
    image_path      TEXT,                   -- 仅 L3 主动截图时存储本地 WebP 路径
    source_app      TEXT NOT NULL,          -- 进程名，如 msedge.exe / SumatraPDF.exe
    source_title    TEXT NOT NULL,          -- 窗口标题
    source_anchor   TEXT,                   -- URL 或本地文件路径/页码标识
    status          TEXT NOT NULL,          -- 状态机枚举，见 5.2
    discard_reason  TEXT,                   -- 'low_value' | 'context_drift' | NULL
    cluster_id      INTEGER,                -- 关联的认知暗礁/灵感簇 ID
    created_at      INTEGER NOT NULL,       -- Unix 毫秒时间戳
    analyzed_at     INTEGER,
    reviewed_at     INTEGER,
    expires_at      INTEGER NOT NULL        -- created_at + 14 天
);

-- 2. AI 推演结果表（支持原地补词重算保留最新版本）
CREATE TABLE beacon_analyses (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    beacon_id           INTEGER NOT NULL REFERENCES beacons(id) ON DELETE CASCADE,
    version             INTEGER NOT NULL DEFAULT 1,
    user_hint           TEXT,               -- 批阅时原地重算补充的关键词
    restored_question   TEXT NOT NULL,
    hook_sentence       TEXT NOT NULL,      -- 一句话反常识钩子
    core_insights_json  TEXT NOT NULL,      -- <= 3 句话核心洞察数组
    modules_json        TEXT NOT NULL,      -- 动态挂载的 1-2 个视角模块 JSON
    topic_tags_json     TEXT NOT NULL,      -- 主题标签数组，用于冷启动降阈值共鸣
    model_used          TEXT NOT NULL,
    total_tokens        INTEGER DEFAULT 0,
    created_at          INTEGER NOT NULL
);

-- 3. 本地向量索引表（含预导入历史笔记底池）
CREATE TABLE beacon_embeddings (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    source_type     TEXT NOT NULL,          -- 'beacon' | 'imported_note'
    ref_id          TEXT NOT NULL,          -- beacon.uuid 或笔记路径 hash
    title_preview   TEXT NOT NULL,          -- 连线命中时展示的标题/摘要
    embedding_blob  BLOB NOT NULL,          -- float32 小端字节序数组
    updated_at      INTEGER NOT NULL
);

-- 4. 跨天聚类表（认知暗礁卡 / 灵感簇 / 周度切片）
CREATE TABLE clusters (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    cluster_type    TEXT NOT NULL,          -- 'reef' | 'inspiration' | 'early_resonance'
    title           TEXT NOT NULL,
    summary         TEXT NOT NULL,
    hit_count       INTEGER NOT NULL,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL
);

-- 5. 本地验证埋点表（支撑第 6 节全部 MVP 衡量指标自测）
CREATE TABLE telemetry_events (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    event_name      TEXT NOT NULL,          -- 'capture_done' | 'capture_escape' | 'review_action' | 'ocr_fail'
    duration_ms     INTEGER,                -- 捕获耗时 / 采集耗时
    payload_json    TEXT,                   -- 附加维度（如 context_source、discard_reason）
    created_at      INTEGER NOT NULL
);

-- 6. 应用配置表（非敏感配置）
CREATE TABLE settings (
    key             TEXT PRIMARY KEY,
    value_json      TEXT NOT NULL
);
```

### 5.2 信标生命周期状态机与关键约束

```mermaid
stateDiagram-v2
    [*] --> queued : "Enter 提交入队"
    [*] --> escalated : "Shift+Enter 逃生舱单向抛射"

    queued --> processing : "Worker 领取任务"
    processing --> ready : "推演成功（受亮光闸门控制可见性）"
    processing --> queued : "网络异常指数退避重试"
    processing --> failed : "连续失败或额度熔断"

    ready --> ready : "原地补充关键词重算（version+1）"
    ready --> exported : "点击存为笔记，写入主力笔记"
    ready --> deep_dive : "下滑 ↓ 移入深挖池（事务校验 COUNT < 5）"
    ready --> archived : "标为已阅，或按 R 记录 AI 理解有误后移入已阅"
    ready --> expired : "14 天未批阅且无跨天共振（自动冷归档）"

    deep_dive --> exported : "外部探讨后完成沉淀"
    deep_dive --> archived : "超 14 天提示后手动降级淘汰"
```

* **已阅（`v0.1`）：** 界面将 `archived` 显示为「已阅」。「标为已阅」沿用 `review_archive_beacon`，在「全部记录」中可恢复为 `ready`。
* **无 API Key 本地闭环与原位补算（`v0.1`）：** 未配置有效 AI 凭据（且非 `localhost`/`127.0.0.1` 本地端点）时，`submit_beacon` 直接以 `status = 'ready'` 入库并刷新亮光闸门，后台 Worker 也会将历史滞留的 `queued` 记录放行到 `ready` 后静默等待唤醒；`list_ready_cards` 与 `get_ready_card_by_id` 使用 `LEFT JOIN beacon_analyses`，无 AI 线索时 `MarkdownExporter` 自动略去 AI 章节。后续保存 API Key 或切换本地端点唤醒 Worker 后，优先清空常规 `queued` 队列，空闲时对仍在 `ready` 且无 `beacon_analyses` 的卡片按 `created_at DESC` 执行原位补算（通过 `attach_analysis_preserving_status` 写入分析且不篡改用户可能已变更的状态；遇 401/403 暂停自动补算，不将本地卡片改写为 `failed`）。已 `archived`/`exported`/`expired` 的无 AI 记录不参与自动补算，可在「全部记录」手动触发单条生成。
* **删除与撤销（`v0.1`）：** `delete_beacon` 在 SQLite 事务内读取记录和所有 `beacon_analyses` 版本，再通过外键级联删除。Rust 内存仅保留最近一次删除的完整快照，5 秒到期或进程退出即释放，无需数据库迁移。`undo_delete_beacon` 在同一事务内恢复原 ID、状态、时间戳、现场、批注及整理历史。原状态为 `processing` 时恢复为 `queued` 并唤醒 Worker，Worker 仅在记录仍为 `processing` 时提交结果。删除及撤销均刷新亮光闸门与列表。
* **撤销提示渐隐（`v0.1`）：** React 在标为已阅与删除的提示到期前 240 毫秒启动 CSS 透明度渐隐，按提示原定期限移除。删除提示使用 IPC 返回的剩余可撤销时间同步倒计时。系统开启减少动画时到期直接收起提示。
* **深挖池硬上限事务约束：** 执行 `ready -> deep_dive` 时在 SQLite 事务内校验 `SELECT COUNT(*) FROM beacons WHERE status = 'deep_dive'`；若结果 `>= 5`，后端直接返回 `ERR_DEEP_DIVE_POOL_FULL` 及当前 5 条深挖卡列表，前端弹出轻量替换选择浮层，确保数据库层绝对无法突破 5 条上限。
* **亮光闸门（Reveal Gate）判定逻辑：** Rust 调度器每 60 秒复核一次，并在启动、保存设置及待阅队列变动时重新判定。只有待批阅卡片可以触发亮灯。
  1. **固定时段**按本地时间判断用户设置的窗口，初始时段为 `12:00–13:30` 和 `18:00–23:00`，允许跨午夜。
  2. **记录后延迟**在 SQLite 中用现有 `created_at` 与 `now - delay` 比较，到时且处于 `ready` 状态的卡片计入边缘提示和估时。整理晚于到期时在整理完成后亮灯。启动及休眠恢复后按当前时间复核。手动主面板仍列出全部 `ready` 卡片。
  3. **整理完成即提醒**沿用原即时模式。设置 JSON 存储 `revealMode` 和 `revealDelayHours`（默认 5，范围 1–24），旧记录缺少模式时按 `alwaysReveal` 回退。模式切换保留自定义固定时段和延迟值。
  4. 自然任务停顿触发保留在 `v0.2` 验证范围。

---

## 6. 非功能性需求（性能、隐私、可观测性）

### 6.1 性能与资源红线

| 指标项 | 硬性目标 | 保障手段 |
| :--- | :--- | :--- |
| **静默常驻内存** | `< 50 MB`（Working Set） | `beacon-review` 平时不创建，关闭即销毁 WebView2 实例 |
| **静默 CPU 占用** | `< 0.5%` | 25Hz 极简光标坐标检测，无后台轮询 OCR、全屏检测或录屏 |
| **捕获窗呼出延迟** | `< 50 ms` | `beacon-capture` 预热驻留内存，仅切换可见性与透明度 |
| **上下文采集耗时** | L1 `< 40 ms`；单帧预缓 `< 80 ms` | 后台工作线程并行抓 L1 选区与窗口单帧预缓，不阻塞交互 |
| **焦点归还延迟** | `< 30 ms` | 提交即同步 `SetForegroundWindow(prev_hwnd)`，不等待网络请求 |

### 6.2 安全与隐私红线
1. **API Key 零明文落盘：** 所有 LLM 服务商 Key 与语音转写 `APIKey` / `APISecret` 均存入 Windows Credential Manager，日志与错误上报严禁打印 Authorization Header、含签名的鉴权 URL 或上下文正文。
2. **截图与麦克风按需采集、零后台残留：** 窗口预缓帧仅暂存内存，用户未主动点击「附带画面」或 `Ctrl+V` 贴图前**绝不落盘、绝不发送给云端多模态模型**，取消或提交即释放；语音输入仅在用户主动触发录音时于独立线程开启麦克风采集（16kHz 单声道 `pcm_s16le` 每 40ms 推流至讯飞实时转写大模型），停止、超时（60s）、提交、取消或关闭窗口瞬间立即发送结束帧并销毁 `cpal::Stream`，守住静默态 `< 50MB` 常驻内存红线。
3. **透明可控剥离：** 任何自动抓到的上下文必须通过左下角胶囊显式告知用户，支持提交前单手点 `×` 剔除；内置并开放敏感进程与窗口标题关键词黑名单配置。

### 6.3 指标自观测（收口于设置诊断区）
所有核心交互指标均通过本地 `telemetry_events` 表静默统计（绝不上传任何第三方服务器），收口在主面板“设置 → 统计与诊断”中（上半区面向日常用户展示累计记录/沉淀入库/队列状态，下半区折叠收纳 `v0.1` 工程自测指标）：
* **平均捕获耗时（ms）** & **P95 呼出延迟**；
* **L1 选区 / 附带画面有效捕获成功率**；
* **逃生舱占比**（`escalated / (queued + escalated)`，自动标红 > 30% 警戒线）；
* **跑偏丢弃率**（`discard_reason = 'context_drift'` 占比）与 **有效沉淀转化率**（`exported / total`）；
* **累计 Token 消耗与预估费用**。

---

## 7. 务实分期研发路线图（`v0.1` → `v0.3` 减法落地）

按“投入产出比（ROI）最高、技术风险后置隔离、每个版本有明确晋级门槛”原则，将整体研发严格拆分为 **3 个可独立交付验证的阶段**（与 [querybeacon_prd.md](querybeacon_prd.md) 第 6 节完全对齐）：

### `v0.1`：极速可自用 MVP（3–5 天上手，验证闭环骨架）
* **Windows 预发布交付**
  * 本机开发用 `pnpm build:desktop` 更新桌面快捷方式指向的可执行文件。向 GitHub 同步时，确认远端目标分支包含本次提交。应用代码或发布配置有变更时，对齐 Git 标签、应用版本和安装包文件名。在 Windows 从该发布提交运行 `pnpm tauri build`，取本次生成的 x64 NSIS 安装包。
  * Tauri 下载打包工具超时时，通过 `gh` 获取当前 Tauri 版本要求的官方 NSIS 工具和插件，并核对 Tauri 源码中的校验值。可通过 `bundle.useLocalToolsDir` 使用 `src-tauri/target/.tauri/` 缓存，再用 `pnpm tauri bundle --bundles nsis` 打包已构建的 Release。受限环境无法运行 NSIS 或连接本机 WebView2 CDP 时，在 Windows 本机环境执行相应步骤。
  * 从安装包提取 `querybeacon.exe`，核对 Windows 文件版本和 SHA-256。包内程序须与本次桌面 Release 构建一致。设置 `QB_SMOKE_EXE` 后在 Windows 交互桌面运行 `pnpm test:smoke`。挂载停靠小块和捕获输入框后，分别通过右 `Alt` 和停靠小块命令读取独立 Windows 文本控件的实际选区。预览与移除测试使用确定的选区及初始尺寸。在目标 Windows 版本上验证安装和首次使用。
  * 用 `gh` 在主仓库创建对应标签的预发布，上传安装包和 `SHA256SUMS.txt`。先核对远端附件与本次测试文件的 SHA-256，再公开发布。发布后核对匿名下载的 SHA-256 和 README 下载入口。[项目发布页](https://github.com/Gaojihan6473/QueryBeacon/releases)
* **纳入范围（高 ROI 核心）：**
  * **完整双入口 + 自动收起与焦点归还：** `beacon-capture` 预热输入窗 + **全局右 `Alt` 双击**（`WH_KEYBOARD_LL`）+ **主屏右缘停靠小块点击展开**（25Hz `GetCursorPos` 悬停微探与穿透切换，绝不因悬停自动展开）+ **展开后 10 秒无操作自动收起** + `SetForegroundWindow` 归还焦点；
  * **极简护心流：** **亮光闸门**（固定时段或记录后延迟，均通过右缘小块汇总提示，并兼容整理完成即提醒）。`beacon-edge` 的悬停胶囊仅展示亮灯状态下的 `readyCount`，格式为「X 条待批阅」。
  * **L1 选区抓取 + 隐私保护：** UIA TextPattern + 无损剪贴板探测 + 左下角透明现场胶囊（可点 `×`）+ 敏感进程黑名单；
  * **统一分流与存储：** `Enter` 入队 / `Shift+Enter` 逃生舱（剪贴板拼接 + 浏览器打开）；SQLite WAL 队列 + 单一 LLM JSON 结构化推演 + Windows Credential Manager 托管 Key；
  * **三段式主面板与极简晚间消化闭环：** `beacon-review` 可缩放主面板（关闭即销毁守住 `< 50MB` 内存红线），内置 **待批阅**（支持 `↑/↓` 切换、通过底部按钮存为笔记或标为已阅、`Space` 展开、`Ctrl+Z` 撤销、手动批注自动保存与原地补词重算；底部终态按钮采用纸墨极简主次样式且不堆叠右侧键帽；放弃冗余的独立“留着再想/深挖池”Tab，未想透条目直接暂留待批阅由 14 天自然代谢兜底）、**全部记录**（全状态含 `expired` 检索与批注编辑）与 **分组引导设置**；后台 `metabolism.rs` 启动即跑并每 30 分钟执行 14 天自然过期归档；本地 Markdown 原子导出自动携带用户批注并清晰隔离 AI 辅助线索。
  * **待批阅列表**由 `list_ready_beacons` 的 SQLite 查询按 `beacons.created_at` 降序提供。同毫秒捕获的记录按 `beacons.id` 降序排列。界面沿用此顺序渲染列表和响应 `↑/↓` 切换，栏头显示当前列表条数。
  * **快捷键引导**由 `src/windows/review/SettingsTabView.tsx` 展示。组合键写作「Shift + Enter」，可任选的键写作「→ 或 Enter」。快捷键的生效范围以捕获窗和主面板各自的监听逻辑为准。
* **明确推迟 / 舍弃：** 放弃 L2 触发瞬间自动视口 OCR 与全屏轮询检测；暂不做向量检索与暗礁聚类、多屏边界避让以及复杂粒子坍缩/纸卡堆叠动效。

### `v0.2`：高频心流打磨版（打透开会 / 编码 / 阅读日常高频闭环）
* **纳入范围：**
  * **捕获提速：** `Alt+S` 静默附带或移除当前画面，`Alt+X` 剥离来源。两组快捷键在捕获窗聚焦且非 IME 组字态时生效。React 根据左侧是否显示来源或选区胶囊，决定截图入口显示为 26px 相机图标还是带文字的「附带画面」按钮。附带后保留左侧胶囊，并在其右侧显示紧凑的画面胶囊。画面胶囊以左边缘为锚点执行 170 毫秒入场动画，系统开启减少动画时直接显示。
  * **输入框实时语音转写（自备讯飞凭据）：** 新增 `src-tauri/src/voice/` 模块（`cpal` 专用线程按需采麦与 16kHz 单声道 `pcm_s16le` 重采样分帧 + `tokio-tungstenite` 实时流式连接科大讯飞实时语音转写大模型 `wss://office-api-ast-dx.iflyaisol.com/ast/communicate/v1` + HMAC-SHA1 签名与单次 60 秒硬上限），`voice_app_id` 存入设置 JSON，`APIKey` / `APISecret` 存入 Windows Credential Manager；未配置时捕获窗隐藏麦克风，已配置后支持点击或 `Alt+V` 启停并经 `beacon:voice-state` / `beacon:voice-transcript` 事件实时上屏，逃生舱图标收拢至捕获窗右上角主面板图标左侧；
  * **系统托盘右键显隐：** 在系统托盘右键菜单增加「隐藏边缘信标 / 显示边缘信标」，按需隐藏 `beacon-edge` 并暂停边缘热区（保留双击右 `Alt` 键盘唤醒），零轮询开销满足共享屏幕与演示防露出；
  * **AI 识趣分流与按需模式：** Prompt 增加备忘/行动速记门控，设置页新增「手动按需生成 AI 线索」开关及每日推演预算软上限；
  * **内外口径对齐：** 同步更新 README 与前端引导微文案，自然覆盖开会、编码、阅读场景。

### `v0.3`：长期思维复利与生态延展版（留存验证后按需迭代）
* **纳入范围（按真实需求逐项挑着做）：**
  * **本地语义复利：** **内存余弦向量检索引擎**（SQLite BLOB）+ 本地 Markdown 历史底池导入 + 前 30 天轻共鸣 + 30–90 天“认知暗礁卡”/“灵感簇”聚类 + **周度认知切片**；
  * **同批碎片 AI 轻汇总：** 选中同批连续记录后手动触发一次个人碎片整理（严格以用户自己记下的内容与现场为主，不做录音转写）；
  * **灯塔与纸卡美学精雕：** **2px 嵌入式微雾光纤 + 1–5 颗呼吸光粒 + 200ms 文字坍缩飞入边条动效**、实体纸卡堆栈厚度与方向键滑飞动效；
  * **多屏与外部生态选装：** `EnumDisplayMonitors` 多屏物理边界自适应避让；Notion / 思源笔记 `NoteExporter` 插件 + 移动端快捷指令/Webhook 极简入队通道。

---

## 8. 推荐工程目录骨架（参考）

```text
QueryBeacon/
├── src-tauri/                      # Rust 核心与 Windows 原生适配层
│   ├── src/
│   │   ├── main.rs                 # 二进制入口（调用 lib::run）
│   │   ├── lib.rs                  # 三窗口生命周期、系统托盘与后台调度装配
│   │   ├── commands.rs             # Tauri IPC 命令与 AppState
│   │   ├── models.rs               # 前后端共享 serde 数据契约
│   │   ├── os/
│   │   │   ├── hotkey.rs           # WH_KEYBOARD_LL 极简状态机（双击右 Alt）
│   │   │   ├── edge_probe.rs       # 25Hz 光标热区与动态锚点探测
│   │   │   ├── focus.rs            # prev_hwnd 记录与 SetForegroundWindow 归还
│   │   │   ├── window_chrome.rs    # Win32 DWM 去透明窗边框与物理像素原子定位/拖动
│   │   │   └── context/
│   │   │       ├── l1_selection.rs # UIA TextPattern + 无损剪贴板探测
│   │   │       ├── clipboard_probe.rs # 剪贴板快照、自动复制与原位恢复
│   │   │       ├── ole_clipboard.rs # 可独立还原的 OLE 数据格式
│   │   │       └── screenshot.rs   # 窗口单帧预缓、预览裁剪与附件管理
│   │   ├── engine/
│   │   │   ├── queue.rs            # Tokio 异步推演 Worker 与熔断重试
│   │   │   ├── reveal_gate.rs      # 亮光闸门调度器
│   │   │   ├── vector.rs           # 内存余弦检索与认知暗礁聚类
│   │   │   └── metabolism.rs       # 14 天冷归档与深挖池上限校验
│   │   ├── llm/
│   │   │   ├── client.rs           # OpenAI 兼容协议 + 分层路由
│   │   │   └── prompts.rs          # 意图还原 / 零字提炼 / 动态模块 Schema
│   │   ├── voice/
│   │   │   ├── mod.rs              # 语音会话状态机、60s 上限与事件派发
│   │   │   ├── audio.rs            # cpal 专用线程按需采麦与 16kHz PCM 重采样
│   │   │   └── xfyun.rs            # 科大讯飞实时语音转写大模型签名与流式解析
│   │   ├── storage/
│   │   │   ├── sqlite.rs           # WAL 连接池与迁移
│   │   │   └── credentials.rs      # Windows Credential Manager 封装
│   │   └── export/
│   │       ├── markdown.rs         # 本地 Obsidian/MD 原子直写
│   │       └── escape_hatch.rs     # 外部 AI 剪贴板/URL 抛射
│   └── Cargo.toml
└── src/                            # React + TypeScript 多窗口前端
    ├── windows/
    │   ├── EdgeWindow.tsx          # 2px 光纤边条与光粒视图
    │   ├── CaptureWindow.tsx       # 悬浮毛玻璃输入窗 + 透明现场胶囊
    │   └── ReviewWindow.tsx        # 有界纸卡批阅流 + 周度切片 + 验证看板
    └── shared/                     # Tauri IPC 类型定义与快捷键 Hook
```
