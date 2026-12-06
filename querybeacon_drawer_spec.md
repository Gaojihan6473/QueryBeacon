# 认知信标（QueryBeacon）抽屉模块重构规格说明（`C1-B` 双翼工作台）

> **文档用途：** 本文档为 QueryBeacon「抽屉（后场）」模块 P0 阶段重构的唯一实现蓝图，可直接交付开发执行。\
> **交付版本：** `v0.2.5`（[querybeacon_prd.md](querybeacon_prd.md) / [querybeacon_trd.md](querybeacon_trd.md) / [AGENTS.md](AGENTS.md)）\
> **设计定稿：** **2C 双翼工作台 × `C1-B` 错层厚纸叠（清透专属色加亮 + 左卡极淡组色底 + 零嵌套）**

---

## 1. 背景、定位与不可突破的红线

### 1.1 问题根源
当前主面板的「草稿」（[ReviewTabView.tsx](src/windows/review/ReviewTabView.tsx)）与「抽屉」（[RecordsTabView.tsx](src/windows/review/RecordsTabView.tsx)）在布局与交互上几乎完全同构（均为“左侧 280px 日期时间线 + 右侧详情纸面”），导致抽屉像一个“还要多点一步才能进入的弱化版收藏夹”，存到 100+ 条后极易沦为按日期堆叠的流水账。

### 1.2 前后场本质分工
- **草稿（前场 · 保持现状不变）：** 承接当下正在发生、依赖现场的碎片，坚持极简时间流与零打断捕获（**捕获浮窗绝不加任何历史关联提示**）。
- **抽屉（后场 · 本次重构目标）：** 承接「未完成但值得留下」及「已处理完想留存备查」的记录，核心能力收敛为**「低认知/操作成本的空间分组秩序」+「强容错检索」**，让记录既看得不乱、挪得顺手，又绝对找得回来。

### 1.3 四条硬设计红线
1. **绝不做“卡片套卡片”（Zero Card-in-Card）：** 同一视野中不出现“圆角描边大盒子套一堆小卡片”，保持 QueryBeacon 暖纸/深岩的呼吸留白质感。
2. **MVP 阶段「未归类」为第一顺位：** P0 无自动分类，新收进抽屉的记录天然落在「未归类」；「未归类」是进入抽屉后的默认左主区视角，底部保持 100% 极简留白。
3. **形状恒定、符合真实纸张物理规律：** 右翼每个分组是一摞真实错层叠放的厚纸——**静息、选中、拖入悬停三种状态下，纸叠形状 100% 保持原样不变**（严禁选中掰齐、严禁横向怪异伸出、严禁拖入悬停变形或只给顶层硬画割裂框）。
4. **各自专属色系加亮 + 辐射亮光克制：** 每个分组按自身低饱和纸色整摞（全部纸层同步）清透加亮，绝不统一刷成橙色；外发光仅作极克制近缘柔影，不刺眼。

---

## 2. 视觉布局与交互规格（`2C × C1-B` 终稿）

### 2.1 顶层结构与文案规范
- **主面板顶栏不变：** 仍保持 `认知信标` | `草稿 / 抽屉` 二段导航 | 主题切换 / 设置 / 窗口控制三键。
- **底部 100% 留白：** 移除原抽屉底部的杂乱入口，**废纸篓入口**安静收于抽屉右翼标题栏右侧（`🗑 N` 与 `+ 新建` 并排）；抽屉为空且废纸篓非空时仍保留进入废纸篓的入口。
- **零黑话中文文案体系（统一采用，禁用“纸叠 / 散纸”等生造词）：**
  - 未分组记录：**`未归类`**
  - 右翼分组区标题：**`抽屉分组`**（搜索时显示 `抽屉分组 · 命中分布`）
  - 新建按钮：**`+ 新建`**（拖拽新建提示为 `新建分组`）
  - 搜索命中徽标：**`命中 N`**
  - 拖卡悬停组内提示：计数切换为 **`+1`**（正文预览保持不变，避免卡片高度抖动）

### 2.2 整体双翼布局（980×640 默认窗宽，最小 720×520）
整块抽屉画布采用细腻微点阵暖纸底（`20px × 20px` 点阵，`1px` 极淡圆点），水平分为左右两翼：

```text
+--------------------------------------------------+---------------------------+
| [ ⌕ 搜索抽屉里的原话、现场、批注或来源…  Ctrl K ] | 抽屉分组      🗑 2  + 新建 |
| (如有 #tag 筛选芯片，内联或紧随搜索栏展示)        | [ ◌ 未归类            4 ] |
|                                                  |                           |
| 未归类  4                叠放建组 / 拖入右侧 →    |  ┌─────────────────┐      |
| ┌──────────────────┐  ┌──────────────────┐       |  │ ● AI 提示词   3 │┐     |
| │ 来源         [复制]│  │ 来源         [复制]│       |  │ 最新一条原话两行… ││┐    |
| │ 原始想法正文      │  │ 原始想法正文      │       |  └─────────────────┘││    |
| │ (最多 3 行截断)   │  │ (最多 3 行截断)   │       |    └─────────────────┘│    |
| │ 时间              │  │ 时间              │       |      └─────────────────┘    |
| └──────────────────┘  └──────────────────┘       |                           |
| ┌──────────────────┐  ┌──────────────────┐       |  ┌─────────────────┐      |
| │ ...              │  │ ...              │       |  │ 问题排查      2 │┐     |
| └──────────────────┘  └──────────────────┘       |  └─────────────────┘│     |
| (如桌上草稿有同词匹配，底部展示轻量跨区提示条)     |    └─────────────────┘     |
+--------------------------------------------------+---------------------------+
             左主翼（flex-1，自适应）                    右翼（固定 312px）
```

### 2.3 左主翼：通栏搜索与卡片流
1. **通栏搜索框（抵满左区内容宽度）：**
   - 与下方双列纸卡左右齐平，支持 `Ctrl+K` 快速聚焦；
   - **多词乱序匹配：** 按空白分词，所有词项均命中即展示。匹配字段为 `rawInput`、`restoredQuestion`、`hookSentence`、`contextText`、`userNote`、`sourceApp`、`sourceTitle` 和 `topicTags`。所属分组名用于显示归属。
   - **保留 `#tag` 芯片与跨区提示：** 从详情点击 `#标签` 或从草稿页携带条件跳转至抽屉时，保留淡琥珀 `[ #tag × ]` 筛选芯片（空输入按 `Backspace` 移除）；若「草稿」中也存在同条件匹配，在左区底部保留现有轻提示「桌上草稿中另有 N 条匹配 → 去草稿查看」。
2. **双列单层纸卡（窄窗 `< 820px` 时自然自适应为单列）：**
   - **左侧卡片对应分组极淡底色（终稿确认项）：**
     - 属于「未归类」的卡片：保持原厂素雅暖纸底（`--bg-elevated`）与 `--border-hairline`；
     - 属于某个右侧分组的卡片：**底色加上非常淡的对应分组颜色**（详见第 3 节 `--drawer-*-tint` / `--drawer-*-tint-bd`），在单组浏览和全库搜索混排时都能温和呼应归属，绝不花哨抢眼；
   - **卡片内容：** 顶行左侧显示来源应用（搜索态改为显示所属分组名）及画面微标 `▣`、已导出鼠尾草绿点，顶行右侧悬停显现高对比胶囊按钮 `复制`（一键复制原文+选区，不触发打开详情）；中部展示用户原文（最多 3 行，搜索态高亮命中词，命中现场时补露 1 行左琥珀细脊摘要）；底行显示时间与悬停微提示；
   - **零成本建组（两卡互叠）：** 当左区处于「未归类」视角时，直接把一张未归类卡片拖放到另一张未归类卡片上，立刻创建新分组并将两张卡收入其中，同时自动进入该新分组的原地重命名输入框。

### 2.4 右翼：`C1-B` 错层厚纸叠与全部手势
1. **结构与纸张质感（`C1-B` 错层厚纸叠）：**
   - 右翼宽 `312px`，极淡底色区隔 + `1px` 发丝左竖线；顶部为 `抽屉分组` 标题、`🗑 N` 废纸篓按钮、`+ 新建` 按钮；其下常驻虚线边框的 `◌ 未归类` 入口（兼拖回未归类落点）；
   - 分组卡片采用**利落 `7px` 实体纸角**：
     - 组内有 `≥ 2` 条记录时，底层露出第 2 张纸：`transform: translate(3px, 3px)`；
     - 组内有 `≥ 3` 条记录时，底层再露出第 3 张纸：`transform: translate(6px, 6px)`；
     - 组内为 `0~1` 条时仅显示单张纸面（避免空组假厚）；
     - 纸叠外留足右侧 `6px`、底部 `5px` 与滚动区安全内距（`px-4 -mx-4 pt-3.5 pb-7`），**确保 360° 零裁切**；
     - 顶层纸面自带极淡顶部切口高光（`inset 0 1px 0`），每层自带极薄纸缝接触影（`0 1px 2px`），营造真实叠纸厚度感；
     - 纸叠内容：首行「选中圆点（仅选中时出现）+ 分组名（双击原地改名）+ 计数徽标」，次行露出该组最新一条原话（最多 2 行）；悬停分组时右上角或微操区提供轻量「重命名 / 删除分组」入口（删除分组需确认或 5 秒撤销，**删组仅将该组记录的 `cluster_id` 置空退回「未归类」，绝不删除任何记录**）。
2. **交互状态严格定义（`C1` 清透提亮派 · 零形状突变）：**
   - **静息态：** 呈现各自色系的柔和底纸色（`base` / `b1` / `b2`）；
   - **悬停态（非拖拽）：** 整摞作为刚体轻轻上浮 `1.5px`，投影略深，**层间相对形状 100% 不变**；
   - **焦点弱化场：** 当右翼选中某个具体分组时，其余未选中分组柔和退至 `opacity: 0.68; filter: saturate(0.75)`（鼠标移至未选中组上瞬间恢复 `100%` 鲜活度；开始拖拽卡片时全部目标恢复 `0.90` 待命）；
   - **选中态（各自专属色清透加亮）：**
     - **形状 100% 保持原样不变**；
     - 整摞 3 层纸同步切换为该组专属的清透高明度纸色（`hi` / `hi-b1` / `hi-b2`）与清晰纸边色（`bd-hi`），计数徽标切为该组专属实心色 + 白色数字，标题前出现 `6px` 同色实心圆点，外层仅附极克制近缘柔影 `drop-shadow(0 3px 7px var(--glow))`；
   - **拖入悬停态（纯高亮、零变形）：**
     - 拖动左区卡片悬停在某个分组上（未松手）时：**严禁缩放、旋转、位移、掰缝或任何变形**；
     - 整摞 3 层同步切至清透亮色（`hi`），纸边切为该组强调色（`ac`），外光为 `drop-shadow(0 0 6px var(--glow))`。拖入单卡时计数徽标切换为 `+1`，正文预览保留原样，卡片高度保持稳定。
   - **松手落位态：** 移入单条记录时，目标组执行一次 `240ms` 整摞轻落动效（`translateY(0) → translateY(2.5px) scale(0.99) → translateY(0) scale(1)`）。
   - **整组拖拽换序：** 拖起「未分组」或自定义分组后，列表中显示与原纸叠等大的占位。松手时让位过渡继续完成，再由分组接替占位并保存顺序。取消时复位，落位后指针再次移动才恢复悬停反馈。系统开启减少动态效果时直接更新位置。
   - **搜索联动（右翼绝不消失）：**
     - 键入搜索词或启用 `#tag` 筛选时，左区显示全抽屉匹配结果，右翼分组列与「未归类」实时计算命中数；
     - 有命中的分组显示 `命中 N` 专属色徽标，**点击可在搜索结果内二次聚焦只看该组**（再点同一组或点左区「看全部命中」取消二次聚焦）；
     - 无命中的分组柔和退隐（`opacity: 0.30; filter: saturate(0.35)`）。

### 2.5 详情阅读与编辑（居中暖纸浮笺 · 零功能倒退）
- 点击左区任意卡片，抽屉画布上方出现轻暖雾遮罩，居中弹出 `max-w-[640px]` 圆角暖纸详情浮笺（保持底层抽屉分组、滚动位置与搜索词不销毁）；
- **完整复用既有组件与行为：**
  - 顶栏显示当前分组胶囊（支持在此下拉/轻点切换所属分组或退回「未归类」）、创建时间与右上角 `✕`（点击遮罩或按 `Esc` 优先关闭详情浮笺，未开详情与设置浮层时 `Esc` 才关闭主窗口）；
  - 纸面正文完整复用 [QuestionDetailContent.tsx](src/windows/review/QuestionDetailContent.tsx)（原始想法原地编辑自动保存、标签行与标签编辑浮层、带 `2px` 琥珀细脊的捕获现场贴条与缩略图放大预览、Markdown 实时预览批注区）；
  - 底部完整复用 [AiClueDrawer.tsx](src/windows/review/AiClueDrawer.tsx) 与 [DetailActionBar.tsx](src/windows/review/DetailActionBar.tsx)（`复制`、`导出/重新导出`、`AI 线索`、`🗑 扔进废纸篓`、`移回草稿`），并保持 `useAutosavedText` 的 650ms 防抖串行自动保存与切换/关闭前强制落盘契约；
  - 键盘切换：打开详情浮笺时支持 `←` / `→` 或 `↑` / `↓` 在当前左区结果集内连续切换上一条/下一条记录（自动提交旧条草稿、重置详情滚动至顶部，对齐 `AGENTS.md` 记录详情回归规范）。

### 2.6 空态与废纸篓视图
- **抽屉完全为空（无抽屉记录且无任何分组）：** 延续既有空态引导（桌上有草稿时引导「回到桌上草稿（N）」；全库为空时提示「双击右 Alt 打开记录框」与「起第一张草稿」；若废纸篓非空，保留入口进入废纸篓）。
- **MVP 起步态（有未归类记录、但 0 个分组）：** 左主区正常展示「未归类」双列卡片，右翼分组区以极淡虚线框引导「还没有分组 · 把左侧任意一条拖到这里，或把两条叠放在一起，立刻建出第一个分组 ✦」（直接作为拖拽新建分组的落点）。
- **废纸篓视图：** 点击右翼 `🗑 N` 切入废纸篓（左上角提供 `← 返回抽屉`），完整保留现有 30 天软删列表、只读详情回看、「捡回草稿」、「彻底清除」与「清空纸篓（二次确认）」全部功能。

---

## 3. Design Tokens 精确色表（可直接写入 `src/styles/tokens.css`）

新分组默认按顺序轮换 5 套低饱和纸色：`amber` → `slate` → `sage` → `ivory` → `rose`（支持用户后续换色扩展，P0 可按序分配）。

### 3.1 暖纸浅色（`:root`）

| 分组色系 | 右翼底纸 `base / b1 / b2` | 右翼清透加亮 `hi / hi-b1 / hi-b2` | 左卡极淡底色 `tint` & 边框 `tint-bd` | 右翼边框 `bd / bd-hi` | 强调色 `ac` & 极弱外光 `glow` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`amber`** | `#f9f0df` / `#f3e5cb` / `#ecdbba` | `#fffaf0` / `#fcefd6` / `#f6e2be` | `#fefaf2` / `rgba(196,112,14,0.13)` | `rgba(196,112,14,0.22)` / `0.42` | `#b55e04` / `rgba(217,119,6,0.14)` |
| **`ivory`** | `#f5f2ea` / `#ede8dc` / `#e4ded0` | `#ffffff` / `#f6f2e9` / `#ede7da` | `#faf8f3` / `rgba(68,60,52,0.105)` | `rgba(68,60,52,0.14)` / `0.34` | `#44403c` / `rgba(87,83,78,0.13)` |
| **`slate`** | `#ecf1f6` / `#e0e9f2` / `#d4e0ec` | `#f7fbff` / `#e9f2fb` / `#dce9f6` | `#f7fafd` / `rgba(48,96,152,0.13)` | `rgba(48,96,152,0.21)` / `0.42` | `#26568a` / `rgba(59,110,165,0.14)` |
| **`sage`** | `#ecf3ee` / `#dfece4` / `#d3e4da` | `#f6fcf8` / `#e7f4ec` / `#d9ecdf` | `#f7fbf8` / `rgba(42,104,86,0.13)` | `rgba(42,104,86,0.21)` / `0.42` | `#215747` / `rgba(47,111,94,0.14)` |
| **`rose`** | `#f7eeeb` / `#efe0db` / `#e7d3cc` | `#fff8f6` / `#faeae5` / `#f3dcd4` | `#fdf8f6` / `rgba(176,78,56,0.13)` | `rgba(176,78,56,0.21)` / `0.42` | `#963b27` / `rgba(180,83,60,0.14)` |

辅助材质变量（浅色）：
- `--drawer-dot: rgba(28, 25, 23, 0.08)`
- `--drawer-rail-bg: rgba(236, 231, 222, 0.28)`
- `--drawer-paper-edge: inset 0 1px 0 rgba(255, 255, 255, 0.72)`
- `--drawer-paper-contact: 0 1px 2px rgba(28, 25, 23, 0.08), 0 0.5px 1px rgba(28, 25, 23, 0.05)`
- `--drawer-paper-lift: 0 6px 14px -5px rgba(28, 25, 23, 0.11), 0 2px 4px -1px rgba(28, 25, 23, 0.05)`

### 3.2 静谧深岩（`[data-theme="dark"]`）

| 分组色系 | 右翼底纸 `base / b1 / b2` | 右翼清透加亮 `hi / hi-b1 / hi-b2` | 左卡极淡底色 `tint` & 边框 `tint-bd` | 右翼边框 `bd / bd-hi` | 强调色 `ac` & 极弱外光 `glow` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`amber`** | `#262118` / `#211c14` / `#1c1811` | `#342c1e` / `#2c2519` / `#241e15` | `#24211b` / `rgba(245,158,11,0.14)` | `rgba(245,158,11,0.24)` / `0.46` | `#fbbf24` / `rgba(245,158,11,0.18)` |
| **`ivory`** | `#212227` / `#1d1e23` / `#18191e` | `#2e3038` / `#272930` / `#212229` | `#232429` / `rgba(255,255,255,0.095)` | `rgba(255,255,255,0.11)` / `0.32` | `#e4e4e7` / `rgba(255,255,255,0.11)` |
| **`slate`** | `#1c222a` / `#181d24` / `#14191f` | `#253140` / `#1f2a37` / `#1a232e` | `#1f2329` / `rgba(96,165,250,0.14)` | `rgba(96,165,250,0.24)` / `0.46` | `#93c5fd` / `rgba(96,165,250,0.18)` |
| **`sage`** | `#1a2320` / `#161f1c` / `#121a17` | `#22322c` / `#1d2a25` / `#18231f` | `#1e2422` / `rgba(52,211,153,0.14)` | `rgba(52,211,153,0.24)` / `0.46` | `#6ee7b7` / `rgba(52,211,153,0.18)` |
| **`rose`** | `#261e1e` / `#211919` / `#1c1515` | `#352626` / `#2d2020` / `#251a1a` | `#252020` / `rgba(248,113,113,0.14)` | `rgba(248,113,113,0.24)` / `0.46` | `#fca5a5` / `rgba(248,113,113,0.18)` |

辅助材质变量（深岩）：
- `--drawer-dot: rgba(255, 255, 255, 0.075)`
- `--drawer-rail-bg: rgba(14, 15, 18, 0.42)`
- `--drawer-paper-edge: inset 0 1px 0 rgba(255, 255, 255, 0.07)`
- `--drawer-paper-contact: 0 2px 5px rgba(0, 0, 0, 0.34)`
- `--drawer-paper-lift: 0 8px 18px -5px rgba(0, 0, 0, 0.50)`

---

## 4. 数据模型、Rust 后端与 IPC 契约

### 4.1 SQLite 增量迁移 `v5`（[src-tauri/src/storage/sqlite.rs](src-tauri/src/storage/sqlite.rs)）
复用 `beacons` 表中已预留的 `cluster_id INTEGER` 字段，零破坏性演进：

```sql
BEGIN;
CREATE TABLE IF NOT EXISTS drawer_groups (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    palette     TEXT NOT NULL DEFAULT 'amber', -- 'amber' | 'slate' | 'sage' | 'ivory' | 'rose'
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);

ALTER TABLE beacons ADD COLUMN group_locked INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_beacons_cluster ON beacons(cluster_id);
COMMIT;
```

**关键数据一致性规则：**
- **名称清洗：** 去除首尾空白，非空，限长 `32` 字符；空名报错拒绝；
- **`palette` 校验：** 仅允许 `amber | slate | sage | ivory | rose`，非法值回落 `amber`；
- **删组不删记录：** `delete_drawer_group(group_id)` 在单事务内先将 `beacons` 中 `cluster_id = group_id` 的记录重置为 `cluster_id = NULL, group_locked = 0`，再删除 `drawer_groups` 行；
- **分组换序：** `reorder_drawer_groups` 持久化抽屉分组及「未分组」的顺序，保留所有记录的原归属。
- **跨空间状态流转：** 将抽屉记录「移回草稿」或「扔进废纸篓」时保留原 `cluster_id`（后续重新收进抽屉或捡回可记住原归属；若原组已被删则查询时由 `LEFT JOIN` 或前端自然归入「未归类」）；
- **人工覆盖锁：** 手动拖入分组或两卡叠建时写入 `group_locked = 1`；拖回「未归类」时写入 `cluster_id = NULL, group_locked = 1`（为 P1 自动归类不覆盖人工决定预留）。

### 4.2 Rust 结构体与 Tauri Commands
1. **[src-tauri/src/models.rs](src-tauri/src/models.rs)：**
   - `BeaconRecordItem` 新增字段：`pub drawer_group_id: Option<i64>`（读取 `beacons.cluster_id`）；
   - 新增结构体：
     ```rust
     #[derive(Debug, Clone, Serialize, Deserialize)]
     #[serde(rename_all = "camelCase")]
     pub struct DrawerGroupItem {
         pub id: i64,
         pub name: String,
         pub palette: String,
         pub sort_order: i64,
         pub created_at: i64,
         pub updated_at: i64,
     }
     ```
2. **[src-tauri/src/commands.rs](src-tauri/src/commands.rs) & [src-tauri/src/lib.rs](src-tauri/src/lib.rs) 注册 6 个命令：**
   - `list_drawer_groups() -> Result<Vec<DrawerGroupItem>, String>`（按 `sort_order ASC, updated_at DESC` 排序）
   - `create_drawer_group(name: String, palette: Option<String>, beacon_ids: Vec<i64>) -> Result<DrawerGroupItem, String>`（支持空建、单卡拖入新建、两卡互叠新建，单事务完成）
   - `rename_drawer_group(group_id: i64, name: String) -> Result<DrawerGroupItem, String>`
   - `delete_drawer_group(group_id: i64) -> Result<(), String>`
   - `move_beacon_to_group(beacon_id: i64, group_id: Option<i64>) -> Result<(), String>`
   - `reorder_drawer_groups(group_ids: Vec<Option<i64>>) -> Result<(), String>`（用 `None` 表示「未分组」）

### 4.3 前端 TypeScript 契约（[src/shared/types.ts](src/shared/types.ts) & [src/shared/ipc.ts](src/shared/ipc.ts)）
- 严禁 `any`，严禁在 UI 组件散写裸 `invoke()`；
- 新增 `export type DrawerGroupPalette = "amber" | "slate" | "sage" | "ivory" | "rose";` 与 `DrawerGroupItem` 接口；
- `BeaconRecordItem` 新增 `drawerGroupId: number | null`；
- `ipc` 对象收口上述 6 个命令调用。

---

## 5. 前端模块化实现建议

- **[src/styles/tokens.css](src/styles/tokens.css) & [src/styles/global.css](src/styles/global.css)：** 补全第 3 节颜色令牌、点阵背景 `.qb-drawer-dot-grid`、`C1-B` 错层厚纸叠样式（`.qb-drawer-stack` 及 `is-selected` / `is-drop` / `just-settled` / `search-miss`）并遵循 `prefers-reduced-motion` 降级动效。
- **[src/windows/ReviewWindow.tsx](src/windows/ReviewWindow.tsx)：** 统一加载与刷新 `drawerGroups` 状态，向 `RecordsTabView` 透传分组 CRUD 与拖拽回调，变更后同步刷新记录与分组列表，并保持与草稿跨区跳转（`CrossSpaceSearchTransfer`）兼容。
- **[src/windows/review/RecordsTabView.tsx](src/windows/review/RecordsTabView.tsx)**（可按需拆出 `DrawerGroupRail.tsx` 与 `DrawerDetailModal.tsx` 保持代码简洁）：
  - 左主翼：通栏搜索框 + `#tag` 芯片 + 乱序高亮渲染 + 双列单层纸卡（含极淡组色底、悬停复制、两卡互叠建组、跨组拖拽）+ 草稿跨区提示；
  - 右翼：`抽屉分组` 顶栏（`🗑 N` + `+ 新建`）+ `◌ 未归类` + `C1-B` 错层厚纸叠列表（双击原地改名、删组、拖入高亮零变形、松手轻落、拖拽换序、搜索命中分布与二次过滤）。
  - 详情浮笺：以选中记录 `id` 为 React `key` 挂载 `QuestionDetailContent` + `AiClueDrawer` + `DetailActionBar`，确保切换记录或关闭浮笺前强制提交正文/批注草稿落盘，零数据串味；
  - 废纸篓视图：完整保留现有 30 天软删查看与恢复/彻底清除/清空能力。

---

## 6. 阶段边界（P0 本次落地 vs P1/P2 延后）

| 阶段 | 范围 | 说明 |
| :--- | :--- | :--- |
| **P0（本次实现）** | SQLite `v5` + 6 个分组 IPC + `2C × C1-B` 双翼抽屉重构 + 多词乱序搜索 + 居中详情浮笺 + 废纸篓兼容 | **零新增外部依赖**；新收进抽屉的记录均先落「未归类」，纯手工极轻拖拽整理 |
| **P1（后续延后）** | 本地体裁规则引擎（AI 提示词/问题排查/摘录）+ 复用 `LlmClient` 向已有分组收敛吸附（尊重 `group_locked`） | 本次 P0 仅预留 `group_locked` 列，**不在本次提前实现** |
| **P2（后续延后）** | 冷门旧组自动折叠降噪 + 草稿主面板高置信度同类旧存轻提示 | 不在本次实现 |

---

## 7. 验收与交付门禁（DoD · 严格对齐 `AGENTS.md`）

实现完成后必须按顺序全部通过以下门禁，不得跳过：

1. **后端单元测试（[sqlite.rs](src-tauri/src/storage/sqlite.rs)）：**
   - 覆盖 `v4 → v5` 迁移、创建分组（空建/带记录建）、重命名校验、移动记录（进组/回未归类与 `group_locked`）、分组换序、删除分组后记录退回 `NULL`。
2. **静态检查与单测：**
   - 前端：`pnpm tsc --noEmit`（零错误）
   - 后端：`cargo fmt --all --check`、`cargo clippy --all-targets -- -D warnings`、`cargo test`（全绿零警告）
3. **Release 同步与真机冒烟回归（[scripts/smoke-desktop.mjs](scripts/smoke-desktop.mjs)）：**
   - 结束旧 `querybeacon.exe` 进程后运行 `pnpm build:desktop`（严禁裸跑 `cargo build --release`）；
   - 更新并运行 `pnpm test:smoke`：
     - 覆盖「草稿」与「抽屉」连续点选记录、打开详情浮笺断言恰好有一份正文和一份批注且归属选中记录、编辑正文/批注后立即切换/关闭并切回确认草稿已写回原记录；
     - 覆盖抽屉分组新建、改名、移入单条记录、占位换序及取消复位、删组与搜索联动。逐帧检查动画途中与停稳后松手时相邻纸叠的位移与外观，检查指针移动前后的悬停反馈（零 Console/JS 异常、零白屏）。
4. **文档双向同步：**
   - 同步更新 [querybeacon_prd.md](querybeacon_prd.md)（2.4 抽屉空间交互说明）与 [querybeacon_trd.md](querybeacon_trd.md)（2.4 前端契约、3.1 SQLite `v5` Schema）。
