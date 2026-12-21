---
name: pdd-ego-listing
description: 拼多多多店铺上架（ego 版）。读素材包 product.json → ego-browser 打开发品页 → 填主图/标题/类目/详情图/品牌/属性/规格/SKU/预览图/参考价/运费模板 → 跑 37 项校验。**只填空与校验，绝不提交。** 用户说「拼多多上架」「上架这个素材包」「pdd发布商品」「多店铺上架」时使用。
---

# pdd-ego-listing（ego 版拼多多上架）

**只填空 + 校验，绝不提交。** 提交需要用户当轮明确授权 + 插件配置 `allowSubmit: true`，双开才生效。

---

## 一、六步流程

```
① pdd_ego_spaces                          → 确认店铺 spaceId
② 问用户：「有现成素材包吗？」
   ├─ 有   → 用那个（跳到 ④）
   └─ 没有 → ③
③ pdd_ego_category_profile({space,cat})   → 侦察（只读）
   pdd_ego_build_pack({profile,outDir})   → 出包给用户填
④ pdd_ego_xlsx_to_product({assets})       → work/product.json
⑤ pdd_ego_run_listing({space,product,freightTemplate,...})
⑥ 落账（上架成功/驳回后必做，见「二、落账」）
```

### ⚠️ 第一步永远是「问用户」，不是翻电脑

| 用户回答 | 做什么 |
|---|---|
| 有 | 直接用 |
| 没有 | 才侦察出包 |
| 不确定 | 请用户给路径，**不要全盘搜** |

**禁止**：翻旧 profile 当"侦察已完成"、翻别人的包当模板、读脚本源码判断"能不能侦察"、glob 全盘搜。

---

## 二、落账（上架后**必做**，别漏）

> ⚠️ 落账缺口报告 2026-12-08：上架成功但**不落账** → 运营日志里一条都没有，交付时发现索引缺 9 条。

### 何时落账

| 时机 | 动作 |
|---|---|
| `⑤ pdd_ego_run_listing` 的 `allPass=true` **且** 用户授权提交后成功 | 落 `listing-new`（`status=审核中` 或 `在售`） |
| 平台约 1 分钟内**驳回**（如「商品分类错误」） | 落 `review-reject`（`status=审核驳回` + `--reason`） |
| 已下架商品**重新上架** | 落 `relist`（脚本自动按当前状态判） |
| **并发批跑**（`run-concurrent.mjs`） | **每个 job 各落一次**，用 `results[].goodsId` + `results[].backStatus` |

### 单条跑：**自动落账**（店铺名自动推断，不用问用户）

选 space 时店铺就已经定了 —— 流程会自己推断出店铺名，**不需要问用户、也不需要传 `shop`**。

```js
pdd_ego_run_listing({ space: 0, product: ".../work/product.json", submitAfterPass: true, allowSubmit: true })
// 就这么多。传了 shop 也能用（覆盖用）
```

日志里会看到：

```
⑬ 落账 = {"ok":true,"root":"D:/店铺运营日志","shop":"鱼越贴饰","goodsId":"...","action":"listing-new","shopHow":"ledger_dir"}
```

**店铺名怎么推断的**（`shopHow` 字段会告诉你是哪一条命中）：

1. 传了 `shop` → 用它（`explicit`）
2. `listTaskSpaces()` 拿 space 的 `profileName`（如 `pdd鱼越`）
3. 去掉 `pdd` 前缀 → 去 `<root>/商品/` 下匹配目录名（`鱼越贴饰` ← `鱼越`）（`ledger_dir`）
4. 都不行 → 用去前缀的 `profileName`（`profile_name`）

> 新店铺（日志里还没有目录）会走第 4 步，得到 `鱼越` 这种简称；如果要精确，可显式传 `shop`。

| 情况 | 行为 |
|---|---|
| 提交成功 | 自动落 `listing-new`（status 取后台状态，如「销售中」→「在售」） |
| 只存草稿（未提交） | **默认跳过**，打印 `⑬ 落账跳过 = 未提交（只存草稿）` |
| 想连草稿也记 | 传 `ledger: {"onDraft": true}` |
| 推断不出店铺名 | 跳过并打印明细（`⑬ 落账跳过 = 推断不出店铺名`） |
| 落账本身失败 | **不阻断上架**，打印 `⑬ 落账失败 = ...` |

> **并发批跑也一样**：`run-concurrent.mjs` 的 job 用 `profile` 走同一套推断，
> 不需要在 job 里填 `ledger.shop`。填了 `job.shop` 也不会优先用（因为可能是简称，
> 会把日志写到 `商品/鱼越/` 而不是 `商品/鱼越贴饰/`，造成分叉）。
> 确实要覆盖时才传 `ledger.shop`。

### 命令（手工补/改状态时）

```bash
node <skill>/record-listing.mjs \
  --shop "碧竹家居" \
  --goods-id 1039405040745 \
  --goods-name "加厚竹节布纹自粘墙贴" \
  --status 在售 \
  --evidence "D:/harness 自动化上架/_runs/pdd-bamboo/run-1-submit2.log"
```

**驳回时**：

```bash
node <skill>/record-listing.mjs \
  --shop "碧竹家居" --goods-id 1039406953460 \
  --goods-name "加厚竹节布纹自粘墙贴" \
  --status 审核驳回 --reason "商品分类错误（请根据商品品类选择对应的正确类目）"
```

### 关键参数

| 参数 | 说明 |
|---|---|
| `--shop` | 店铺名（**中文名**，如「碧竹家居」，不是 spaceId） |
| `--goods-id` | 上架返回的 `draftId`/`goodsId`（`pdd_ego_run_listing` 的结果里有） |
| `--goods-name` | 商品标题 |
| `--status` | `审核中`（默认）/ `在售` / `审核驳回` / `已下架` / `仓库中` |
| `--reason` | 驳回原因（`status=审核驳回` 时用） |
| `--root` | 日志根；**不传会自动探测**（D:/店铺运营日志 → E: → 用户目录） |
| `--run-id` | **幂等键**：同 runId 重复跑不会重复写 |
| `--dry-run` | 只看会写什么，不落盘 |

### 铁律

1. **落账失败不阻断上架** —— 但要**显式输出** `ledger: failed`，不能静默吞掉。
2. **必须先确认日志根**：脚本会在第一次调用时打印 `[ledger] root=...`，**看一眼是否是你预期的那个目录**。
3. **幂等**：重跑同一条请复用同一个 `--run-id`（如用批次号），否则会重复 append。
4. 落账产物：`商品/<店铺>/<goodsId>/` 下 `商品档案.json` + `商品历史.md` + `操作记录.jsonl`，并更新 `索引/商品索引.json`。

---

## 三、上架前必问（6 项）

1. **哪个店铺**（先 `pdd_ego_spaces`）
2. **哪个素材包**（`product` → `.../work/product.json`）
3. **运费模板**（每店不同！不确定就填 `"__ASK__"` 先列出再停）
4. **是否存草稿**（默认 false）
5. **是否允许提交**（默认不提交）
6. 详情图模式（默认 `batch`，**不用问**，用户要逐张才切 `strict`）

---

## 四、红线

- 不新建运费模板、不改价、不上下架、不碰订单/客服/投流
- **不代替用户点「提交并上架」**
- 失败就停：`freight_template_failed` / `category_mismatch_on_form` / `spec_table_failed` 都要人工介入，**不要绕过**

---

## 五、规格维度的六种形态（实测全过）

| 形态 | dimensions 示例 | 说明 |
|---|---|---|
| 单维 | `['尺寸']` | 1 个规格类型 |
| 双维（无自带区） | `['颜色','尺寸']` | 2 个规格类型 |
| 双维（有自带区） | `['颜色分类','尺寸']` | 颜色分类走类目自带区（⑤d） |
| 3 维 | `['颜色分类','厚度','尺寸']` | 2 自带区 + 1 自建 |
| 只有自带区 | `['颜色分类','厚度']` | `build=[]`，不建规格类型 |
| **服饰（颜色+尺码）** | `['颜色分类','尺码']` | 尺码是 **radio 模板（中国码）+ checkbox**，`fillSizeZone` 处理；不建规格类型 |

**关键规则**：

- **单值列不算矩阵维度**（厚度全是 4 → 不进 dimensions，只由 ⑤d 填一次）
- 多值自带区（颜色分类 10 色）参与矩阵行数
- 需要 `builtinDecisions` 时**直接传参**：`builtinDecisions: {"颜色分类":"颜色","厚度":"ignore"}`，不用手造 run-config.json

---

## 六、十个必知的坑

| # | 坑 | 现象 |
|---|---|---|
| 1 | **素材包目录只能有一个 xlsx**（备份放包外） | 否则读到备份 → 只生成 1 个 SKU |
| 2 | 页面默认预置了规格类型 | 流程已自动「清空默认类型 → 重建」，不用管 |
| 3 | 类目叶子名带斜杠（`桌布/台布`） | 搜索时已自动取第一段 |
| 4 | 品牌留空 | `read_excel` 默认给 `无品牌/无注册商标`（平台真实文案） |
| 5 | **ego 视口只有 524px 高**，固定高度弹窗底部按钮出界 | 所有点按钮**优先 DOM click**，坐标点击只作兜底 |
| 6 | 「推荐使用以下分类」面板会取代「下一步」 | 流程已自动点选目标分类卡；**重试前会重新点卡**（面板可能重渲染） |
| 7 | **动态必填属性**（如面膜「是否为特殊用途化妆品」）填了「产地」才出现，侦察抓不到 | 校验会明确报 `errors: 缺 XXX`；需人工补填 |
| 8 | **不要按名字猜「是不是自带区」**（「颜色」既可能是自带区「颜色分类」，也可能是自建类型「颜色」）| 用 ⑤d 的 `probe` 或 ⑥ 的 `SPEC_DIMS` 判断 |
| 9 | **② 类目推荐面板偶发为空**（约 18% 概率，同批同流程也会中） | 报 `category_failed:retryable:no_exact_match [category_panel_empty]` → **补跑一次即可**，不是标题/包/配置问题 |
| 10 | **标题框先出现、页面初始化后到** —— 填得太早会被页面重置 | 填完 1.5s 就变回 `0/60`（日志却写着 `ok:true`）→「下一步」被标题校验挡住。`fillTitle` 已修（见下） |

### ② 标题填写的时序（2026-12-21 修复）

**现象**：日志 `② 标题 = {"ok":true,"value":"…"}`，但页面「商品标题」是空的（字数 `0/60`），点「下一步」被前端校验拦住 → `not_on_form:reco_panel_stuck` / `next_button_no_effect`。

**根因**（实测，同一 `fillTitle` 对照）：

| 填的时机 | T+0.5s | T+1.0s | T+1.5s | 之后 |
|---|---|---|---|---|
| 输入框一出现（0.6s）就填 | 30 字 `57/60` | 30 字 `57/60` | **0 字（清空）** | 一直 0 |
| 等 3 秒再填 | 30 字 `57/60` | 同上 | 同上 | 稳 12s+ |

→ **输入框在 ≠ 页面就绪**。框刚出来时页面还在初始化，填进去的字约 1.5s 后被打回 0/60。
旧的 `fillTitle` 只在敲完字后 3 秒内读一次 `input.value`（那时还是 30）→ 报 `ok:true`，实际没留下。

**修法（已打在 `pdd_flow_ego.mjs` 的 `fillTitle` 里）**

1. 填完先等 600ms 读一次；若 `value === title`，**再等 2 秒复核**（同时读 `value` 和页面计数器 `\d+ / 60`）；
2. 复核仍在才算 `ok:true` —— 返回 `{ ok, value, counter, attempts }`（日志里能看到 `counter:"57/60"`）；
3. 没站住就**重填**，最多 3 次；仍不行返回 `{ ok:false, reason:"title_not_sticky", value, counter }`；
4. 终校验 ⑩ 仍有 `[pass] title:` 兜底（`raw.title === P.title`）。

**回归实测（2026-12-21，未提交）**

- 踢脚线-店1-链01：attempt 1 ⑥ 规格表偶发 → attempt 2 全过 → `allPass=true`，草稿 `1044809453153`；
- 踢脚线-店1-链02：attempt 1 一次过 → `allPass=true`，草稿 `1044854715422`；两条 `[pass] title:` 都过、错误 0。

> 顺带：`⑥ 规格表 spec_table_not_ok:""` 仍偶发（规格值逐个提交约一半 `ok:false`，每轮只涨几个值），
> 但 tool 的 `retryOnFail`（换新 tab 重试）能救回来 —— 上两条都是重试后过。

### 怎么判断「偶发可重跑」vs「需人工」

失败的 `reason` 里带 **`retryable`** 就是可重跑：

```
category_failed:retryable:no_exact_match [category_panel_empty] waited=27s
  | 平台推荐面板偶发为空（等 27s 无候选）→ 补跑一次即可，不是配置问题
```

| 错误 | retryable | 怎么办 |
|---|---|---|
| `[category_panel_empty]` | ✅ | **直接重跑一次**（实测 17 条里 3 条中，重跑 100% 成功） |
| `[category_picker_not_open]` | ✅ | 同上（分类弹窗没弹出来） |
| `[category_not_found]` | ❌ | 有候选但不匹配 → 人工确认类目名/路径 |
| `[category_ambiguous]` | ❌ | 命中多个 → 人工选定 |
| `not_on_form:reco_panel_stuck` | ✅ | 工具层会自动换 tab 重跑 |
| `submit_blocked_by_dialog:*` | ❌ | 看弹窗原文（价格预警/发货时间）→ 改价或改图 |

---

## 七、工具速查

| 工具 | 用途 | 关键参数 |
|---|---|---|
| `pdd_ego_env` | 自检（ego/Python/space） | — |
| `pdd_ego_spaces` | 列店铺 space | — |
| `pdd_ego_category_profile` | 侦察类目（只读） | `{space, cat, withOptions}` |
| `pdd_ego_build_pack` | 出素材包 | `{profile, outDir, shop, spu}` |
| `pdd_ego_xlsx_to_product` | 包 → product.json | `{assets}` |
| `pdd_ego_run_listing` | 上架（填+校验，不提交） | `{space, product, freightTemplate, saveDraft, builtinDecisions}` |
| `pdd_ego_freight_templates` | 列该店运费模板 | `{space}` |
| `pdd_ego_probe_shop` | 只读探测页面状态 | `{space}` |

**落账用脚本（不是插件工具）**：

| 脚本 | 用途 | 关键参数 |
|---|---|---|
| `skill/record-listing.mjs` | 上架后落账（新链接/驳回/重上架） | `--shop --goods-id --goods-name --status [--reason] [--run-id] [--root] [--dry-run]` |
| `skill/product-ledger.mjs` | 底层台账库（被上面调用） | — |

**优先用插件工具，不要自己拼路径。**

> ★ 落账脚本在 **skill 目录**下（与 SKILL.md 同级）。安装包里如果没有，用仓库路径 `D:\dsh-plugins\dsh-plugin-pdd-ego\skill\record-listing.mjs`。

---

## 八、侦察的两条铁律

1. **先读页面已有值**：很多类目进页面就白给了规格类型（如 `尺寸/款式`）→ 先读 `input[placeholder^="规格类型"]` 的 value，再尝试点按钮读枚举。
2. **读 option 必须限定浮层**：全局 `[role=option]` 会读到上一条属性下拉的残留（实测混进 9 个风格词）。

---

## 九、详细文档（需要时再读）

| 文档 | 内容 |
|---|---|
| `docs/素材包出包规范.md` | 14 节：目录结构 / 4 sheet / R1-R5 行结构 / 下拉机制 / 校验规则 / 9 个坑 / 3 维矩阵 / 上架层实测 / 侦察问题处理 |
| `docs/单维与自带区-实测补充.md` | 21 节：四种规格形态、厚度填值、"款式"选不中的真相 |
| `docs/templates/素材包模板.xlsx` | 空模板（填完即用） |
| `docs/发布与同步.md` | 两个 GitHub 仓库的分工 + 一键同步 + 交付前必做 |
| `skill/references/SKILL-v1.1.67-完整版.md` | **历史存档（不再维护）**：v1.1.67 完整版 |
| `scripts/ASK-BEFORE-LISTING.md` | 上架前必问清单（详细版） |
| `skill/record-listing.mjs` | 落账脚本：新链接 / 审核驳回 / 重新上架，支持 `--dry-run` 与 `--run-id` 幂等 |
| `skill/product-ledger.mjs` | 台账底层库：商品档案 / 历史 / 索引（日志根自动探测） |

---

## 十、退出码

| 码 | 含义 |
|---|---|
| 0 | 完成 |
| 2 | 用法/配置错误 |
| 3 | 侦察失败（选类目失败/不写 profile） |
| 4 | needs*（需要用户决定，如 `builtin_needs_user_decision`） |
| 5 | failed |
