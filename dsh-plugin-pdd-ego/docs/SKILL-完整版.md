---
name: pdd-ego-listing
description: 拼多多多店铺上架（ego 版）。读素材包 product.json，经 ego-browser 打开商家后台发品页，依次填主图/标题/类目/详情图/品牌/属性/规格/SKU/预览图/参考价/运费模板，最后跑 34 项 validateForm；只填空与校验，绝不提交。用户说「拼多多上架」「上架这个素材包」「pdd发布商品」「多店铺上架」「换成XX运费模板」时使用。
---
<!--
⚠️ 历史归档，不再维护（archived 2026-12-04，v1.1.68）
这是 v1.1.67 时的完整版 skill/SKILL.md（403 行）。
当前生效的 agent 入口是 skill/SKILL.md（132 行精简版）。
本文件仅供查历史细节 —— **不要同步更新**，也不要把它当作真相。
-->


# pdd-ego-listing（ego 版拼多多上架）

与 `pdd-product-listing`（Playwright 版）等价的上架执行层，底座换成 **ego-browser**（不需要 Chrome 调试端口、不需要 playwright-core）。

## 执行层在哪

执行层**随插件包分发**，位于本包的 `scripts/` 目录（与 `skill/` 同级），不需要手工指定路径：

| 文件 | 作用 |
|---|---|
| `scripts/pdd_flow_ego.mjs` | 执行层，105 个导出（原插件 74 个 API 全覆盖 + 运费模板/截图/辅助函数） |
| `scripts/run_listing_ego.mjs` | 10 步上架编排（查重→类目→主图标题→详情→品牌属性→**运费模板**→规格→SKU→预览→价格→校验） |
| `scripts/cli-ego.mjs` | 命令入口：`spaces` / `freight` / `current` / `run` / `probe` |
| `scripts/tools/build_product.py` | listing.json + 素材目录 → `product.json`（独立版，不依赖原插件） |
| `scripts/tools/read_excel.py` | 店透视/素材包 Excel → 结构化 SKU JSON（独立版，需要 `openpyxl`） |
| `scripts/tools/xlsx_to_product.py` | 整包一键生成 `work/listing.json` + `work/product.json`（read_excel + build_product 的胶水） |
| `scripts/ASK-BEFORE-LISTING.md` | **上架前必须问用户的清单**（完整版） |
| `scripts/run-config.json` | 上架参数；仓库里只放模板 `run-config.example.json` |

**优先用插件工具，不要自己拼路径。** 工作目录、ego-browser、Python 解释器都由插件解析后注入：

- `pdd_ego_spaces` — 列店铺 space
- `pdd_ego_freight_templates` / `pdd_ego_set_freight_template` — 列/选中运费模板
- `pdd_ego_probe_shop` — 只读探测当前页面
- `pdd_ego_run_listing` — 跑上架编排（可传 `configPath` / `space` / `product` / `freightTemplate` / `saveDraft`）
- `pdd_ego_xlsx_to_product` — 从 `<包>/商品信息.xlsx` 生成 `work/product.json`（新素材包必做）
- `pdd_ego_build_product` / `pdd_ego_read_excel` — 素材与 Excel 转换

只在工具不可用时才退化到命令行；命令行里的脚本路径由持有绝对路径的一方给出，**不要猜路径**。

## 素材包准备（先问用户，再决定做什么）

### ⚠️ 第一步永远是**问用户**，不是翻电脑

动手之前先问一句：

> 「这个商品你有现成的素材包吗？（有 `商品信息.xlsx` 的那种）」

| 用户回答 | 你要做的事 |
|---|---|
| **有** | 直接用那个素材包 → `pdd_ego_xlsx_to_product({assets})` |
| **没有** | 才去侦察出包 → `pdd_ego_category_profile` → `pdd_ego_build_pack` |
| 不确定 / 让你找 | 请用户给路径；**不要自己全盘搜** |

### ❌ 明令禁止的四个动作

1. **翻旧 JSON 当“侦察已完成”**
   `D:/ego-pdd/category-profiles/` 里的旧 profile 是历史数据，平台的属性/下拉/规格类型会变：
   **旧数据不能用 ≠ 不用重新侦察**
2. **翻别人的素材包当模板**
   别的类目、别的商品的包，结构可以参考，但不能当成“这个商品的素材包”
3. **读脚本源码来判断“能不能侦察”**
   比如看到 `scrape_profile.mjs` 里有写死的临时主图路径，就断定“侦察会失败” → 实际上第一遍就成功了
4. **用 glob/find 全盘搜索现成文件**
   搜不到不等于没有；搜到了也不等于能用

### 正确顺序

```
① pdd_ego_spaces                      确认店铺 space
② 问用户：「有现成素材包吗？」
   ├─ 有 → pdd_ego_xlsx_to_product → pdd_ego_run_listing
   └─ 没有 → ↓
③ pdd_ego_category_profile({space, cat})    真跑一次侦察
④ pdd_ego_build_pack({profile, outDir})     出包给用户填
⑤ 用户填完 → pdd_ego_xlsx_to_product → pdd_ego_run_listing
```

**侦察失败再排查**（看日志、看页面状态），但**不能因为“怀疑会失败”就跳过侦察去找现成的**。

## 素材包格式（没有 product.json 时先做这步）


素材包通常只有 `<包>/商品信息.xlsx` 加一个 `拼多多/<包名>/{商品轮播图,商品详情,预览图}`，**没有 `work/product.json`**。这时先跑：

```
pdd_ego_xlsx_to_product({ assets: "<包目录>" })
```

- 产出 `<assets>/work/listing.json` 与 `<assets>/work/product.json`；返回值里的 `product` 是可直接传给 `pdd_ego_run_listing` 的绝对路径
- **属性直接取自 Excel 的产品属性列**（材质/特点/风格/图案元素/墙贴样式/厚度/产地/工艺/适用空间/底胶种类/中层厚度…），**不需要参考包**；多值单元格（逗号/顿号/斜杠分隔）会拆成候选数组
- 品牌单独走 `brand` 字段，不进 `attributes`
- `attrsFrom` 只是**可选的覆盖**：给了参考 `product.json` 才按同名键覆盖 Excel 的值，用于修正个别字段，不是必需品
- 属性值**不保证都能被发品页下拉接受**：填不中的项会进 `needReview`，交付时必须原样列给用户，不要当成已填完
- 生成后会提示哪些图接近 3MB 上限，按需先压图

## 运行时配置（都有默认值，按需覆盖）

| 配置项 | 环境变量 | 默认 | 说明 |
|---|---|---|---|
| `egoBrowser` | `PDD_EGO_BROWSER` | 自动探测 | ego 安装目录（含版本子目录）→ PATH |
| `pythonPath` | `PDD_PYTHON` | 自动探测 | 优先选能 `import openpyxl` 的解释器 |
| `workDir` | `PDD_WORK_DIR` | 包内 `scripts/` | 执行层目录，一般不要改 |
| `logFile` | `PDD_EGO_LOG` | 系统临时目录 | 包可能装在只读位置，日志不落包内 |
| `timeoutMs` | — | 900000 | 单次调用超时 |
| `allowSubmit` | — | `false` | **提交总开关**，只有显式开启才可能提交 |
| `verbose` | — | `false` | 调试日志 |

## 上架前必问（硬规则）

真跑之前先问用户，6 项：

1. 上架到哪个店铺？（先跑 `pdd_ego_spaces` 确认 spaceId，不确定就问用户）
2. 用哪个素材包？（`product` 指向 `.../work/product.json`）
3. **运费模板**：用店铺默认，还是指定某个模板？（`freightTemplate`；不确定就填 `"__ASK__"`，流程会先列出该店模板再停下）
4. 是否保存草稿？（默认 **false**，只有显式 `saveDraft:true` 才存）
5. 是否允许提交？（**默认不提交**；必须当轮明确授权，且插件配置 `allowSubmit:true`）
6. **详情图上传模式**：`detailMode` 默认 `batch`（批量、快、只做总数判定）；需要逐张严格（慢、有错位风险）时显式设 `strict`——**默认不用问**，用户要求逐张时才切

> 运费模板**每店不同**，自建模板各店各异：以发品页下拉枚举为准（`pdd_ego_freight_templates`），物流工具页不等于全集。

## 上架参数（`run-config.json`）

```json
{
  "spaceId": 3,
  "product": "<素材包>/work/product.json",
  "saveDraft": false,
  "skipDup": true,
  "freightTemplate": "__ASK__",
  "submitAfterPass": false,
  "allowSubmit": false,
  "shot": false,
  "video": ""
}
```

- `freightTemplate`：留空=保持店铺默认；填模板名=选中并回读；`"__ASK__"`=先列模板停下等用户确认
- `shot:true`：每步截图到 `<素材包>/shots/`（可用 `shotDir` 改）
- `skipDup:true`：跳过查重（仅测试用）
- `assetRoots`：白底图/视频的搜索根目录，可覆盖默认搜索顺序
- `submitAfterPass` 与 `allowSubmit` **必须同时为真**才会提交；只开 `submitAfterPass` 会打印「已跳过提交」并继续

## 商品视频（④b）

流程里有独立的 **④b 商品视频** 步骤：定位「商品视频」区（排除左侧发布助手侧栏误命中）→ 该区的
`input[type=file]` → `setInputFiles` → 轮询该区状态（`found / imgs / hasError / placeholder / done`）。

**视频来源（二选一）**

1. **自动解析**：素材包目录里任意层级、路径含「视频」字样的 `*.mp4` 会被自动找到
   （例如 `<素材包>/拼多多/<包名>/视频/视频_1.mp4`）
2. **显式指定**：`run-config.json` 里 `"video": "<mp4 绝对路径>"`

素材包没有视频时该步**自动跳过**，校验项 `product_video` 记为 pass（`素材包无视频(跳过)`），
不会因为缺视频卡住整条链路。

**平台规格（实测能过的）**

| 项 | 要求 | 实测 |
|---|---|---|
| 时长 | ≤ 60s | 19.6s |
| 大小 | ≤ 3MB | 2.3MB |
| 宽高比 | 1:1 / 16:9 / 3:4 | 720×960（3:4） |
| 编码 | h264 + aac | h264/aac |

上传耗时约 **35–43 秒**（`how:"setInputFiles"`）；已存在视频时走 `already` 分支，不重复上传。

**校验口径**（`validateForm`）

- `videoDone` → `product_video: pass`
- `videoExpected === false`（素材包无视频）→ `product_video: pass（跳过）`
- 其余（页面上找不到视频、有错误标记）→ `product_video: fail`

**排障**：若视频区报 `视频上传错误`，流程会先清区重试一次，仍失败才跳过；
平台对视频还有「时长/尺寸/编码」硬校验，被拒时先 `ffprobe` 看一眼再重试。

## 类目自带区块（实时探测，**不写死类目**）

不同类目在「商品规格」区常有**自带维度**（如地毯的「颜色分类」= 主色+备注、「厚度」= 勾选+mm）。
本流程**实时探测**这些区块，不按类目名硬编码：

1. 在「商品规格」区内扫描**短中文标签（≤6 字）**，且其所在行必须有真实控件（文本输入有非空 placeholder / 有 checkbox）
2. 过滤噪声标签：`商品规格 / 请依据 / 请选择 / 添加规格 / 删除 / 排序 / 上移 / 下移 / 置顶 / 自定义 / 批量 …`
   - 另外，**占位符全是「规格类型1/2…」的输入框是「添加规格类型」的输入位，不是维度值区** → 直接跳过并记进 `ignored`（2026-11-27 墙贴类目就栽在这里：把「尺寸」「款式」两个类型输入位当成自带维度，导致 `build` 只剩颜色、`type2` 被占，SKU 全填不进去）
3. 用同义词把标签与 `product.json` 的维度配对：
   `颜色分类≈颜色≈花色≈色系≈主色`、`尺寸≈尺码≈大小`、`厚度≈薄厚`、`款式≈样式≈型号`、`克重≈平方克重≈重量≈毯重`
4. 按控件形态填值：
   - `text-pair`（如主色+备注）：按 **placeholder 特征**定位值框，只填值框，备注永远留空
   - `checkbox+number`（如厚度）：先勾选，再按属性/维度值填数字（没有值就留空）
   - `text`：逐值填
5. 只有**真的填进去了（`filled.length > 0`）**的自带区才算承载该维度；`filled` 为空的一律视为没覆盖，仍要建规格类型（2026-11-27 修复）
6. 矩阵行数校验仍按**全维度乘积**（`expectRows`），与只建 1 个类型无关

### ⚠️ 匹配不到时必须问用户（硬规则）

`fillCatalogBuiltinZones` 返回：

```json
{
  "probe":   [{"label":"颜色分类","shape":"text-pair","ph":["选择或输入主色","备注（偏深/浅等）"]}],
  "filled":  {"颜色分类":{"label":"颜色分类","mode":"text","filled":["…"]}},
  "skipped": ["尺寸"],          // 匹配不到 → 交给规格类型（正常）
  "unmatched": []               // ❗探测到但没匹配上的自带区 → 必须让用户决定
}
```

- `unmatched` 非空 → 流程**抛错停下**（`builtin_needs_user_decision`），并把标签/形态/占位原样打给用户
- 不要静默把这些区块当"无关"跳过，也不要直接走规格类型
- 用户确认后写进 `run-config.json`：

```json
"builtinDecisions": {
  "表面处理": "材质",     // 把这个自带区当作「材质」维度填
  "规格型号": "ignore"    // 明确忽略
}
```

- 只想跳过这次询问（仅调试）：`"builtinAsk": "skip"`（生产环境不要用）

### 已知案例（踩坑记录）

| 日期 | 类目 | 现象 | 根因 | 状态 |
|---|---|---|---|---|
| 2026-11-27 | 竹节布墙贴 | 探测出 `尺寸/款式` 两个“自带区”，`build` 只剩颜色，SKU `writes 0`、库存 0/39996 | 把「上移/下移」排序按钮 + 「规格类型1/2」类型输入位当成维度 | 已修（噪声过滤 + `ignored` + `filled` 非空才算覆盖） |

### 换类目时的排查顺序

1. 先跑一次，看日志 `⑤d 自带区块 = {"probe":[...]}` 认了哪些区
2. `unmatched` 为空 → 正常；有内容 → 按上面的 `builtinDecisions` 给出映射后再跑
3. 若新类目的控件形态不在 `text / text-pair / checkbox+number` 里，把 `probe` 那一行贴回来，需要补一种形态

## 类目侦察 + 素材包骨架（没有素材包时先做这步）

要上架的类目还没素材包时，**先侦察类目，再生成骨架交用户填**：

1. `pdd_ego_category_profile({ space, cat })` —— 只读侦察，产出 `category-profile.json`：
   - `attrs[]`：属性名 / 控件（brand|select|text）/ placeholder / 已填值 / `options[]`（下拉可选值）
   - `specTypes[]`：平台「添加规格类型」的候选类型列表（点按钮 → 点「规格类型1」的 selectValue → 读 `[role="option"]`，实测 30 项：尺寸/款式/型号/…/颜色/容量/花型；读完刷新页面撤销，保持只读）
   - `imageReqs`：轮播图 / 辅助图 / 详情 / 视频 / 讲解视频 / 商详视频 的**页面原文要求**
   - `catId` + 类目路径
2. `pdd_ego_build_pack({ profile, outDir, shop, spu })` —— 生成素材包骨架：
   - `商品信息.xlsx`（5 sheet：怎么填 / 类目要求 / 基本信息 / 属性 / SKU）
   - 六个图片目录（商品轮播图 / 商品详情 / 白底图 / 规格图片 / 商品视频 / SKU模板）
3. 用户填标题·价格·属性·规格值 + 丢图 → `pdd_ego_xlsx_to_product` → `pdd_ego_run_listing`

### ⚠️ specTypes 抓取的两条铁律（2026-12-03 修复）

1. **先读页面已有值**：很多类目进发布页就白给了规格类型（如墙贴 `尺寸`/`款式`）。
   `dumpCategoryProfile` 现在**先读 `input[placeholder^="规格类型"]` 的 value** 作为第一来源，
   再尝试点「添加规格类型」读枚举；返回空时写 `specTypesSource`（`existing` / `button_not_found` / `no_type_input` / `enum`）。
   > 不要把它当"平台没有规格类型"。
2. **读 option 必须限定在当前浮层**：全局 `querySelectorAll('[role=option]')` 会读到上一条属性（如风格）下拉的残留
   → 实测地毯类目因此混进 9 个风格词（39 项）。现在只读「紧贴规格类型 input 下方 + 左边缘对齐」的浮层。

### 素材包的必填与规格列（2026-12-03 修复）

- **必填属性**：`make_pack` 的 R4 `required` 用 `profile.attrs[].required`（平台标「重要」），
  表头会加 `* ` 前缀（`* 毯重`）。**不要**只看 `★` 前缀。
- **厚度/宽度/长度/克重/重量** 已加入 `read_excel` 的 `DIM_CANDIDATES` → 可作为规格维度列。
  > 之前它不在白名单，导致地毯类目的「厚度」自带区建列后被静默丢弃。

### 素材包规范与模板

- 格式规范全文：`docs/素材包出包规范.md`
- 空模板：`docs/templates/素材包模板.xlsx`；生成器 `scripts/tools/make_template.py`
- **素材包目录里只留一个 `商品信息.xlsx`**（备份放包外，否则 `xlsx_to_product` 会读到备份）

**实现要点（改这块前必读，2026-12-01 实测结论）**
- **属性定位必须用平台结构**：`[data-testid="beast-core-form-item"][id^="basic.propertys."]`
  → `item.querySelector("label")` 取属性名（去掉「重要」前缀 = 必填）、`item.querySelector("input")` 取控件；
  **每个属性有自己的 `id`（`basic.propertys.N.value`）**，点击时按 id 取该 form-item 内的 input。
  ⚠️ 不要按 label 文本找行 / 不要坐标配对：实测会把「清洁方式」也定位到「底部材质」那一行（同一 input 被点两次，
  读到别人的选项、且可能在页面上把值选上）
- 下拉可选值只能**点开读浮层**（页面无初始数据）：浮层是 `body` 末尾的 absolute/fixed 面板，
  判据 = **紧贴 input 下方**（dy ∈ [-20,170]）+ **左边缘对齐**（±60px），并轮询等待出现（≤3s）
- **侦察是只读操作**：每个属性只点一次、只用 `Esc` 关闭、**绝不点任何选项**；点下一个之前先确认「没有打开的下拉」
  （否则下一次点击会落到上一个下拉的选项上，把值选进表单）
- 读到的浮层若与「点击前同一位置的内容」完全相同 → 判为残留面板，记 `stale_popup` 不采信
- 个别属性（`厚度` 纯输入框、`地理标志` 需资质）没有下拉 → 留空由用户手填，不影响上架
- 实测覆盖率（地毯类目 19 属性）：可选值 17/19 正确、必填标记 100%、图片视频要求 100%

## 详情图上传模式（`detailMode`）

详情区（商品详情，≤50 张）有两种上传方式，用 `run-config.json` 的 `detailMode` 选择：

| 值 | 行为 | 耗时 | 风险 |
|---|---|---|---|
| `batch`（**默认**） | **一次塞全部**：等「容器数=N **且真图数=N**」才判成功（只等容器数会在转码期误报 `realImgs=0`） | 约 2–3 s/张（13 张 ≈ 30 s） | 快且稳；**失败不做任何自动修补**，总数不齐就由 ⑩ 校验拦下、不提交 |
| `strict` | **逐张上传**：每张等该位置出现真实 `pfs.pinduoduo` 图；失败 → 删占位 → 重传（最多 6 次/单张等 40s）；6 次仍失败则**整批停下** | 约 7–9 s/张（13 张 ≈ 100 s+） | 慢；且「删占位 + 重传」实测会引入**顺序错位 / 容器溢出**（12 被 13 覆盖、容器 16>13） |

> 为什么默认 batch（2026-11-24 起）：
> 1. strict 的失败处理是自己写的「删这一格 → 重传」，删除索引一错就会删掉已成功的图（实测「第 12 张被删、第 13 张顶位、再传一次 13」）；
> 2. batch 把顺序交给平台（详情区是**追加式列表**，按一批的上传顺序落地），实测 13/13、16/16 全部正确；
> 3. 判据用「容器数 + 真图数」双达标，失败就明确停，不做自动化乱动。
>
> **主图**例外：主图是**固定 10 个槽位**（按位置渲染），批量并发会错位 → 主图仍逐张；失败按用户口径**整批重传（不删除）**。
> 详情图失败时**不自动兜底重传**（⑨b 只告警），交人工决定。
## 关键差异（相对 Playwright 版）

- 连接：`claimTaskSpace` / `takeOverTaskSpace`（spaceId）而不是 `connectShop(port)`
- 速度：`fillSkuRowsCDP` 用 CDP `Runtime.evaluate` 一次性填（绕开 ego evaluate 15s 上限），72 SKU ≈ 66s
- 运费模板：新增 4 个函数（`ensureFreightOtherMode` / `readFreightTemplate` / `listFreightTemplates` / `setFreightTemplate`），选择逻辑与属性下拉完全一致
- 导航：`gotoUrl` 容错（ego 的 `goto` 只等 `load` 且 15s）
- 详情图默认 **batch**（批量 + 容器数/真图数双达标）；strict 仅作备选（有删格错位风险）
- **主图**失败按用户口径**整批重传（不删除）**；只有详情图才允许“删那一格重传”
- 规格值填值走**检测式**（落值即继续，不固定 sleep），墙贴 4 SKU 全流程 ≈ 100s
- 品牌填充 **3 次重试**（实测偶发选不上「祺讯」会变成「无品牌/无注册商标」）

## 红线

- 不新建运费模板、不改价、不上下架、不碰订单客服投流
- 不代替用户点「提交并上架」；提交必须 `allowSubmit` 与 `submitAfterPass` 双开
- 失败就停：`freight_template_failed` / `category_mismatch_on_form` / `spec_table_failed` 都要人工介入，不要绕过

## 上架后落账（必须）

新链接上架成功后，用新生成的商品 ID 落账：

```bash
node skill/record-listing.mjs --shop <店铺> --goods-id <新商品ID> --goods-name "<商品名>" --status 审核中 --evidence <报告/截图>
```

- 新链接：`action=listing-new`，`before=未上架`，`after=审核中/在售`
- 已下架商品重新上架：`action=relist`，`before=已下架`
- 不适用 `product_delisted` 拦截；新链接上架前没有 goodsId
- 落账路径：`店铺运营日志/商品/<店铺>/<商品ID>/`

## 退出码

| 码 | 含义 |
|---|---|
| 0 | 完成 |
| 2 | 用法/配置错误 |
| 3 | jobs/preflight 未通过 |
| 4 | needs* |
| 5 | failed / job_timeout |

## 并发模型

```bash
node scripts/run-concurrent.mjs config.json
```

并发参数（`scripts/run-concurrent.mjs` 配置顶层）：

| 键 | 默认 | 说明 |
|---|---|---|
| `concurrency` | `jobs.length`（不配=全开） | 全局同时跑的 job 数 |
| `jobTimeoutSec` | `900` | 超时用 `taskkill /T` 杀进程树、清理登记 space，结果 failed |
| `keepSpace` | `false` | job 级；true 时保留临时 space |
| `staleSpaceMinAgeMs` | `max(15min, jobTimeoutSec×2)` | 启动扫僵尸 space 的年龄阈值 |

`run-concurrent` 产物：`_runs/concurrent-<stamp>-<pid>/concurrent-report.json`（`results[]` 含 jobId/shop/profile/product/spaceId/status/validateAllPass/submitted/error/logPath/wallSec）、每 job 日志、`run.done`；stdout `CONCURRENT_ITEM=` / `CONCURRENT_REPORT=`。

- `profile` = 店铺登录身份；`space` = 并发单位；`page` = 一个上架 job。
- 一个 job 独占一个 `space + page`；同一 space 内不并行多个上架。
- 同一个 profile 可以并发，但每个 job 用独立 space；不同 profile 天然独立。
- 同 profile 的 space/page 创建阶段按 profile 文件锁串行，page 就绪后再并发。
- 同一个 `goodsId`/素材包加锁，禁止两个 job 同时上架同一商品。
- runner 默认自动创建临时 space，任务结束 `finish({keep:[]})` 清理；`keepSpace:true` 可保留。
- 强杀/崩溃恢复：每个临时 space 登记到 `_runs/<batch>/job-N.space.json`；独立 watchdog 在父进程退出后按登记清理，启动时清扫超过 15 分钟的同类僵尸 space。
- 素材包锁记录持有进程 pid/host；强杀后下一次同素材包任务立即回收锁，不再等 180 秒。watchdog 首次清理成功即退出；无 owner 的旧锁 60 秒视为残留。
- 管理命令：`node scripts/space.mjs list` / `clean <spaceId|spaceName>` / `sweep [minAgeMin]`；只清 `ownership=agent`。
- 自测：`node scripts/cleanup-self-test.mjs [profile]`；不打开商品页，只验证死锁回收、临时 space 创建/清理。
- watchdog 自测：`node scripts/watchdog-self-test.mjs`；验证父进程强杀后清理请求正确，以及 `run.done` 时不误清理。
- 超时：`jobTimeoutSec` 生效；超时用 `taskkill /T` 杀进程树、清理登记 space、返回失败。同机活锁不会按时间误删。实测真实素材包 25 秒 SIGTERM 强杀后无残留。
- 默认只填不提交：`submitAfterPass:false`、`allowSubmit:false`；提交仍需原有双开关。
- 登录失效：发布页检测到 `/login` 或扫码/账号登录页时抛 `login_required:<url>`，runner 返回 failed，不继续填表。
- 每个 job 独立日志/结果；成功判定看 `validateForm allPass=true`，失败不伪造成功。

实测 2026-11-30：同 profile 2 路、跨 profile 4 路（店铺B 2 + 店铺C 2）并发上架，均 4/4 `done`、`validateForm allPass=true`，单条约 415～459s；全程未提交、未存草稿，临时 space 已清理。

```json
{
  "concurrency": 2,
  "jobs": [
    { "shop": "<店铺A>", "profile": "<profile-A>", "product": "<素材包A>/work/product.json" },
    { "shop": "<店铺B>", "profile": "<profile-B>", "product": "<素材包B>/work/product.json" }
  ]
}
```

## 多店铺约定

- 一个 `profile` 只对应一个店铺，`profile` 是唯一身份。
- `shop` 只用于展示和账本/产物目录，不用于定位登录态。
- 配置必须显式给 `{ shop, profile }`，不按店铺名猜 profile。
- 登录、space、操作都按 profile 隔离。
- profile 缺失/失效 → `shop_not_logged_in` / `login_required`，不自动映射。
- 账本/产物路径按 shop 分：`<root>/<shop>/...`。

## 规格维度的四种形态（2026-12-02 实测）

| 形态 | 页面 | dimensions | 实测 |
|---|---|---|---|
| 双维（无自带区） | 建 2 个规格类型 | 2 个 | 36/36 |
| 双维（有自带区） | 建 1 个 + 自带区 | 2 个 | 36/36（真实 50 SKU 全 pass） |
| **单维** | 建 1 个 | 1 个 | 37/37 |
| **只有自带区** | 不建规格类型 | 1 个 | 38/38 |

要点：
- 厚度这类「勾选+数字」区：**不要点勾选框**，直接填数字，平台会自动勾上；没值就什么都不做
- 素材包里某维度**留空** → ⑤d 不传该维度（不填/不勾）、⑥ 不建该规格类型
- 单维支持只放松了「行键/校验键」的固定两维判断（D1/T1、want、V1、spec_types），列定位一直靠 headTexts 实时探查，没动
- spec_types 校验改成宽松：只要求「我建的类型都在」，页面自带多余类型不算错
- 已知限制见 docs/单维与自带区-实测补充.md
> **素材包格式规范全文**：docs/素材包出包规范.md（目录结构 / 4 sheet / R1~R5 行结构 / 下拉机制 / read_excel 校验规则 / 8 个已知坑）
