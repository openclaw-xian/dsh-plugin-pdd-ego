---
name: pdd-ego-listing
description: 拼多多多店铺上架（ego 版）。读素材包 product.json → ego-browser 打开发品页 → 填主图/标题/类目/详情图/品牌/属性/规格/SKU/预览图/参考价/运费模板 → 跑 37 项校验。**只填空与校验，绝不提交。** 用户说「拼多多上架」「上架这个素材包」「pdd发布商品」「多店铺上架」时使用。
---

# pdd-ego-listing（ego 版拼多多上架）

**只填空 + 校验，绝不提交。** 提交需要用户当轮明确授权 + 插件配置 `allowSubmit: true`，双开才生效。

---

## 一、五步流程

```
① pdd_ego_spaces                          → 确认店铺 spaceId
② 问用户：「有现成素材包吗？」
   ├─ 有   → 用那个（跳到 ④）
   └─ 没有 → ③
③ pdd_ego_category_profile({space,cat})   → 侦察（只读）
   pdd_ego_build_pack({profile,outDir})   → 出包给用户填
④ pdd_ego_xlsx_to_product({assets})       → work/product.json
⑤ pdd_ego_run_listing({space,product,freightTemplate,...})
```

### ⚠️ 第一步永远是「问用户」，不是翻电脑

| 用户回答 | 做什么 |
|---|---|
| 有 | 直接用 |
| 没有 | 才侦察出包 |
| 不确定 | 请用户给路径，**不要全盘搜** |

**禁止**：翻旧 profile 当"侦察已完成"、翻别人的包当模板、读脚本源码判断"能不能侦察"、glob 全盘搜。

---

## 二、上架前必问（6 项）

1. **哪个店铺**（先 `pdd_ego_spaces`）
2. **哪个素材包**（`product` → `.../work/product.json`）
3. **运费模板**（每店不同！不确定就填 `"__ASK__"` 先列出再停）
4. **是否存草稿**（默认 false）
5. **是否允许提交**（默认不提交）
6. 详情图模式（默认 `batch`，**不用问**，用户要逐张才切 `strict`）

---

## 三、红线

- 不新建运费模板、不改价、不上下架、不碰订单/客服/投流
- **不代替用户点「提交并上架」**
- 失败就停：`freight_template_failed` / `category_mismatch_on_form` / `spec_table_failed` 都要人工介入，**不要绕过**

---

## 四、规格维度的五种形态（实测全过）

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

## 五、六个必知的坑

| # | 坑 | 现象 |
|---|---|---|
| 1 | **素材包目录只能有一个 xlsx**（备份放包外） | 否则读到备份 → 只生成 1 个 SKU |
| 2 | 页面默认预置了规格类型 | 流程已自动「清空默认类型 → 重建」，不用管 |
| 3 | 类目叶子名带斜杠（`桌布/台布`） | 搜索时已自动取第一段 |
| 4 | 品牌留空 | `read_excel` 默认给 `无品牌/无注册商标`（平台真实文案） |
| 5 | **ego 视口只有 524px 高**，固定高度弹窗底部按钮出界 | 所有点按钮**优先 DOM click**，坐标点击只作兜底 |
| 6 | 「推荐使用以下分类」面板会取代「下一步」 | 流程已自动点选目标分类卡 |
| 7 | **动态必填属性**（如面膜「是否为特殊用途化妆品」）填了「产地」才出现，侦察抓不到 | 校验会明确报 `errors: 缺 XXX`；需人工补填 |
| 8 | **不要按名字猜「是不是自带区」**（「颜色」既可能是自带区「颜色分类」，也可能是自建类型「颜色」）| 用 ⑤d 的 `probe` 或 ⑥ 的 `SPEC_DIMS` 判断 |

---

## 六、工具速查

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

**优先用插件工具，不要自己拼路径。**

---

## 七、侦察的两条铁律

1. **先读页面已有值**：很多类目进页面就白给了规格类型（如 `尺寸/款式`）→ 先读 `input[placeholder^="规格类型"]` 的 value，再尝试点按钮读枚举。
2. **读 option 必须限定浮层**：全局 `[role=option]` 会读到上一条属性下拉的残留（实测混进 9 个风格词）。

---

## 八、详细文档（需要时再读）

| 文档 | 内容 |
|---|---|
| `docs/素材包出包规范.md` | 14 节：目录结构 / 4 sheet / R1-R5 行结构 / 下拉机制 / 校验规则 / 9 个坑 / 3 维矩阵 / 上架层实测 / 侦察问题处理 |
| `docs/单维与自带区-实测补充.md` | 21 节：四种规格形态、厚度填值、"款式"选不中的真相 |
| `docs/templates/素材包模板.xlsx` | 空模板（填完即用） |
| `docs/发布与同步.md` | 两个 GitHub 仓库的分工 + 一键同步 + 交付前必做 |
| `skill/references/SKILL-v1.1.67-完整版.md` | **历史存档（不再维护）**：v1.1.67 完整版 |
| `scripts/ASK-BEFORE-LISTING.md` | 上架前必问清单（详细版） |

---

## 九、退出码

| 码 | 含义 |
|---|---|
| 0 | 完成 |
| 2 | 用法/配置错误 |
| 3 | 侦察失败（选类目失败/不写 profile） |
| 4 | needs*（需要用户决定，如 `builtin_needs_user_decision`） |
| 5 | failed |
