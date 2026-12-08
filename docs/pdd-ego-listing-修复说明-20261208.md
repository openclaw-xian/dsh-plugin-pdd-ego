# pdd-ego-listing 修复说明（2026-12-08）

> 对应两份报告的修复结果：
> - 《上架问题报告》(14 项)
> - 《落账缺口报告》(1 主因 + 3 缺陷)
>
> **版本：1.3.5** ｜ 两边仓库都已更新

---

## 一、一句话总结

| 报告 | 修复 | 需要你做的事 |
|---|---|---|
| 上架问题报告 | **12 / 14 项已修**，2 项给了替代方案（未改代码） | **重启一次 DSH**（让新工具生效） |
| 落账缺口报告 | **主因 + 3 个缺陷全部修完** | 无（下次上架自动落账） |

**你已经手工补录的那 9 条不用动**，新逻辑是幂等的，不会重复写。

---

## 二、上架问题：修了什么（你实际会看到的变化）

### 2.1 P0 —— 会直接导致上架失败/上错的，全修了

| 报告编号 | 现象 | 现在的行为 |
|---|---|---|
| **P0-1** | 类目 `墙贴` 被平台改成 `背景墙贴`，重试也不行，整条中断 | **按路径重合度选卡**：`墙贴` 就选 `墙贴`，不会再被 `背景墙贴` 骗走 |
| **P0-2** | Excel 写 `2.00mm（含）-2.50mm（不含）`，进页面变成 `2.00`，下拉里没这个选项 | **区间值原样保留**，不再乱抽数字 |
| **P0-3** | 日志说 `ok:true`，页面还是「请选择」 | **改成看页面实际显示了什么**，没填上就如实报失败，不再假成功 |
| **P0-4** | 12 个类目属性（材质/风格/工艺…）全被丢，`attributes` 只剩 1 项，却照样 `allPass` | **属性 1 项 → 14 项**，全部进表单 |
| **P0-5** | 「款式」只有 1 个值，既没进规格也没进属性，信息完全丢失 | **保留为第二规格维度**（`dimensions = ['颜色','款式']`） |

**实测对比（竹节布第 1 条链接）**：

```
修复前：类目=背景墙贴 ❌ | 属性 1 项 | 款式丢失
修复后：类目=墙贴   ✅ | 属性 14 项 | 款式=第二维 | 40 项校验全过
```

### 2.2 P1 —— 工具/接口层

| 报告编号 | 现象 | 现在 |
|---|---|---|
| **P1-6** | `pdd_ego_run_listing` 报 `unknown tool` | ✅ 已修（根因见第三节）。重启后可直接用，**超时也放宽到 20 分钟** |
| **P1-7** | 在商品编辑页查运费模板只回 `no_other_label` | ✅ 明确返回 `need_publish_page` + 提示「请先进发品页」 |
| **P1-8** | 并发批跑不能提交；`submitted` 恒 false；拿不到 goodsId | ✅ job 里可传 `submitAfterPass` + `allowSubmit`（**两个都 true 才提交**）；结果带 `goodsId / draftId / backStatus` |
| **P1-11** | 属性失败时输出的候选里混着「非二手/新疆西藏收费默认模板」等别的下拉文案 | ✅ 只在**当前弹出的浮层**里取 |
| **P1-12** | 「商品名称」每轮都报 `needReview`，像没填完 | ✅ 页面没这个属性就静默跳过，`needReview: []` |
| P1-9 | 长任务看不到进度（stdout 被缓冲） | ⚠️ **未改**，用下面的替代方案 |
| P1-10 | pwsh 下日志走 stderr，命令总是 `exit 1` | ⚠️ **未改**（是 ego 自身行为），用下面的替代方案 |

**P1-9 / P1-10 的替代做法**：

```powershell
# P1-9：想看进度 → 传 shot: true，然后盯 shots/ 目录的文件时间戳
# P1-10：别用 pwsh 的 2>&1，改用 cmd /c
cmd /c "ego-browser.exe nodejs -e "…""
#   或者：忽略 exit code，只看日志里有没有 "validateForm allPass = true"
```

### 2.3 P2 —— 数据正确性

| 报告编号 | 现象 | 现在 |
|---|---|---|
| **P2-13** | 4 张预览图文件名颜色与图片内容整体错位，`sku_previews 4/4` 照样 pass | ✅ 加了「文件名颜色词 ↔ SKU 颜色词」一致性检查，不一致会报 `preview_color_mismatch` |
| **P2-14** | 满件折扣默认 9.9 折，等于**偷偷改成交价**（29.9 → 29.60） | ✅ **默认关闭**，要开必须显式传 `fullDiscount: 9.9` |

> ⚠️ P2-13 只能查「文件名 vs 数据」不一致。**「文件名 vs 图片内容」都不一致**（本次就是）插件查不到，只能靠人工/OCR。

---

## 三、P1-6 `unknown tool` 的真相

报告说工具不存在，但**工具一直是存在的**——是**注册失败**，而且失败时只写日志、不外报。

两个原因：

1. **参数类型不合法**：`builtinDecisions` 用了 `type: 'object'`，工具 schema 只认 `string/number/boolean/integer/array` → 整个工具注册失败 → 调用时就是 `unknown tool`
   → 已改成 **string（JSON 字符串）**，同时仍兼容直接传对象
2. **工具层超时太短**：原来用插件默认超时，`run_listing` 要 2~5 分钟
   → 已给这个工具**单独设 20 分钟**

**顺带**：`pdd_ego_run_listing` 的返回值现在丰富多了（以前只有 `ok + 4000 字符日志尾巴`）：

```json
{
  "ok": true,
  "allPass": true,
  "anyFail": false,
  "submitted": false,
  "draftId": "1039653429924",
  "goodsId": null,
  "backStatus": null,
  "firstFailItem": null,
  "logTail": "...",
  "submitAllowed": false
}
```

> `goodsId` 只在**真的提交成功**时才有值（未提交只有 `draftId`），避免把草稿 ID 当成上架 ID。

---

## 四、落账：修了什么

### 4.1 之前为什么会漏

> **脚本和目录结构全都完好，但 `SKILL.md` 里的「落账」这一步被删掉了。**

agent 按文档执行 → 不知道要做这一步 → 9 条链接一条都没进运营日志，而且全程没有任何提示。

### 4.2 现在怎么落账

#### 方式 A：让插件自动落（推荐）

**单条跑** —— **什么都不用传**，店铺名会自动推断：

```js
pdd_ego_run_listing({
  space: 0,                    // ← 选 space 时店铺就定了
  product: ".../work/product.json",
  submitAfterPass: true,
  allowSubmit: true,
})
```

日志里会看到：

```
⑬ 落账 = {"ok":true,"root":"D:/店铺运营日志","shop":"鱼越贴饰","shopHow":"ledger_dir","action":"listing-new",...}
```

**店铺名怎么来的**（不用你填）：

| 次序 | 来源 |
|---|---|
| 1 | 传了 `shop` 就用它（覆盖用） |
| 2 | space 的 `profileName`（如 `pdd鱼越`） |
| 3 | 去掉 `pdd` → 匹配 `店铺运营日志/商品/` 下已有的目录名（`鱼越` → **`鱼越贴饰`**） |
| 4 | 都不行 → 用去前缀的简称（`鱼越`） |

实测三个店铺都对得上：

| space 的 profileName | 日志目录 | 推断结果 |
|---|---|---|
| `pdd鱼越` | `鱼越贴饰` | ✅ `鱼越贴饰` |
| `pdd碧竹` | `碧竹家居` | ✅ `碧竹家居` |
| `枝枝` | `枝枝家居` | ✅ `枝枝家居` |

| 情况 | 行为 |
|---|---|
| 提交成功 | 自动落账 |
| 只存草稿 | **默认跳过**（草稿不算上架），提示 `⑬ 落账跳过 = 未提交` |
| 想连草稿也记 | 加 `ledger: {"onDraft": true}` |
| 推断不出店铺名 | 跳过并打印明细（罕见，新店铺才会） |
| 落账失败 | **不阻断上架**，只打印 `⑬ 落账失败 = ...` |

**并发批跑** —— 同样自动推断，**不用填店铺名**：

```json
{
  "jobs": [
    { "shop": "鱼越", "profile": "pdd鱼越", "product": "...", "ledger": { "onDraft": true } }
  ]
}
```

job 的 `profile`（`pdd鱼越`）会走和单条跑一样的推断 → 落到 `商品/鱼越贴饰/`。

#### 方式 B：手工补录（改状态 / 补历史）

**正常上架成功**：

```bash
node <skill>/record-listing.mjs \
  --shop "碧竹家居" \
  --goods-id 1039405040745 \
  --goods-name "加厚竹节布纹自粘墙贴" \
  --status 在售 \
  --evidence "D:/harness 自动化上架/_runs/pdd-bamboo/run-1-submit2.log"
```

**平台驳回**：

```bash
node <skill>/record-listing.mjs \
  --shop "碧竹家居" --goods-id 1039406953460 \
  --goods-name "加厚竹节布纹自粘墙贴" \
  --status 审核驳回 --reason "商品分类错误（请根据商品品类选择对应的正确类目）"
```

**只想看看会写什么**：加 `--dry-run`

**并发批跑自动落账**（不用手调）：job 里加 `ledger`

```json
{
  "jobs": [
    {
      "shop": "鱼越", "profile": "pdd鱼越", "product": "...",
      "ledger": { "shop": "鱼越家居", "root": "D:/店铺运营日志" }
    }
  ]
}
```

### 4.2.1 店铺名为什么以「日志目录」为准

同一个店在三个地方有三种写法：

| 来源 | 写法 |
|---|---|
| space 的 profileName | `pdd鱼越` |
| 配置里的 `job.shop` | `鱼越` |
| 你在日志里建的目录 | `鱼越贴饰` |
| 平台页面上的全称 | 可能是 `鱼越百货旗舰店` |

**以日志目录为准**，因为它才是你实际在用的归档名。
推断不了才回退到简称，全都不行才需要你传 `ledger.shop`。

> 如果按 `job.shop`（`鱼越`）落账，会和已有的 `鱼越贴饰` 分成两个目录，以后查历史就断了。

### 4.3 三个状态变化（自动/手工都一样）

| 情况 | 写入内容 |
|---|---|
| 上架成功 | `pdd-ego-listing / listing-new / 新链接上架 / success` |
| **平台驳回** | **`pdd-platform / review-reject / 平台审核驳回 / failed`** ← 独立事件，不混进上架成功 |
| 已下架重上架 | `pdd-ego-listing / relist / 重新上架 / success` |

### 4.4 另外修的两处

**① 日志根不再写错盘**

原来默认往 `C:\Users\<你>\店铺运营日志` 写（那个目录不存在），而真实日志在 `D:\店铺运营日志`
→ 结果是**在 C 盘悄悄新建一套空日志**，从此两套分叉，谁都以为自己在写对的地方。

现在会**自动探测**并打印：

```
[ledger] root=D:/店铺运营日志 (探测命中)
```

**第一次使用时请看一眼这行**，确认是不是你预期的目录。

**② 幂等：重跑不会重复写**

```bash
# 同一条用同一个 --run-id 重跑 → 第二次 duplicate=true，不会多写一行
node record-listing.mjs ... --run-id batch-2026120801
```

并发批跑会自动用 `batch-<时间戳>-<job序号>`，天然幂等。

### 4.5 落账产物

```
D:\店铺运营日志\
├─ 商品\<店铺>\<goodsId>\
│   ├─ 商品档案.json      当前状态
│   ├─ 商品历史.md        markdown 表格（人看这个）
│   └─ 操作记录.jsonl     全量事件（含 runId/evidence）
└─ 索引\商品索引.json
```

---

## 五、验证结果（都是实跑，不是推断）

### 5.1 上架（竹节布第 1 条链接，含 P0-1~P0-5 全部场景）

```
② 检测到「推荐使用以下分类」面板 → 点选目标分类: 家居饰品 > 贴饰 > 墙贴   ← P0-1
② 类目 = "家居饰品 > 贴饰 > 墙贴"                                        ← 没被改名
⑤ 下拉属性 = {"ok":true,"needReview":[]}                                 ← P1-12
⑥ 规格表 = {rows:4, type1:"颜色", type2:"款式"}                          ← P0-5
⑩ validateForm allPass = true（40 pass / 0 fail）
```

数据层：

```
dimensions: ['颜色', '款式']              ← 之前只有 ['颜色']
attributes: 14 项                        ← 之前只有 1 项
中层厚度: ['2.00mm（含）-2.50mm（不含）']  ← 之前是 '2.00'
```

### 5.2 服饰类回归

```
⑤d 尺码区 = {filled:[S,M,L,XL,2XL,3XL]}
⑤d 尺码表 = {missed:[], paramsOn:[区间值,区间值,身高(cm),体重(kg)]}
⑦ 填值 = {covered:12, stockSum:600}
⑩ allPass = true（26 pass / 0 fail）
⑨c 满件折扣 = （不出现）          ← P2-14 生效
```

### 5.3 工具调用（通过 `pdd_ego_run_listing` 工具本身）

```json
{
 "ok": true, "allPass": true, "submitted": false,
 "draftId": "1039653429924",
 "configPath": "...\\run-config.json",
 "submitAllowed": false
}
```

### 5.4 落账

| 测试 | 结果 |
|---|---|
| 正常落账 | `action=listing-new / result=success` ✅ |
| **驳回落账** | `skill=pdd-platform / action=review-reject / result=failed` ✅ |
| 日志根探测 | `[ledger] root=D:/店铺运营日志 (探测命中)` ✅ |
| 幂等（同 runId 重跑） | `duplicate: true`，recordId 不变 ✅ |
| 换 runId | `duplicate: false`，正常新增 ✅ |
| **并发自动落账**（2 job） | 2/2 成功，索引 entries=2，两个商品目录都生成 ✅ |
| **单条跑自动落账 · 跳过分支** | `⑬ 落账跳过 = 未提交（只存草稿）` ✅ |
| **单条跑自动落账 · onDraft** | `⑬ 落账 = {"ok":true,"status":"草稿",...}`，落盘 3 个文件 + 索引 1 条 ✅ |
| **单条跑店铺名自动推断** | `shop:"鱼越贴饰"`，`shopHow:"ledger_dir"` ✅ |
| **并发店铺名自动推断**（job.shop=鱼越） | 两个 job 都 `shop:"鱼越贴饰"`，索引 shops 只有 1 个 → **无分叉** ✅ |

---

## 六、你需要做什么

### 1. 重启一次 DSH（必须）

因为改了 `lib/index.mjs`（工具注册），**旧实例不会自动更新**。

重启后验证一下：

```
调 pdd_ego_run_listing({space: 0, product: "..."})
→ 不该再报 unknown tool
```

### 2. 上架后**不用做任何事**（落账全自动）

```js
pdd_ego_run_listing({ space: 0, product: "..." })   // 就这样
```

店铺名自动推断、提交成功自动落账、日志根自动探测。

如果想核对，跑完看一眼：

```bash
# 索引里能查到本次的 goodsId
type D:\店铺运营日志\索引\商品索引.json

# 或者看商品目录有没有生成
dir D:\店铺运营日志\商品\鱼越贴饰\
```

> 只存草稿的话默认**不落账**（草稿不算上架）。要记草稿加 `ledger: {"onDraft": true}`。

### 3. 那几个「设计选择变了」的地方，请确认是否符合你的预期

| 变更 | 影响 |
|---|---|
| **满件折扣默认关闭** | 以前不传也会打 9.9 折，现在不传就不打折。要开请显式传 `fullDiscount: 9.9` |
| **`status` 枚举扩到 5 个** | 驳回请用 `--status 审核驳回 --reason "..."`，会写成独立事件 |
| **落账日志根自动探测** | 第一次会打印 `[ledger] root=...`，请确认是 `D:\店铺运营日志` |

---

## 七、已知限制（未修，都有替代方案）

| 项 | 为什么没修 | 你怎么办 |
|---|---|---|
| **P1-9** 长任务进度不可见 | ego 的 stdout 缓冲行为，改动风险大 | 传 `shot: true`，盯 `shots/` 目录时间戳 |
| **P1-10** pwsh 下 exit code 1 | ego 把日志写 stderr，不是我们能改的 | 用 `cmd /c` 调用，或忽略 exit code 只看 `allPass` |
| **P2-13 的图片内容层面** | 需要 OCR，插件做不到 | 预览图按颜色命名时人工核对一次 |
| 动态必填属性（如面膜「是否为特殊用途化妆品」） | 侦察时页面还没出现该字段 | 校验会明确报 `errors: 缺 XXX`，人工补 |
| 4.5 类目官方名映射 / 4.6 维度默认值 | 优先级低，靠 `seen` 列表自纠错 | 如需精确可手工指定 |

---

## 八、你手工补录的那 9 条怎么办

报告里你已经按官方 schema 补齐了，并提醒「如果作者再用官方脚本补一次会重复」。

**建议：不用动。** 现在的逻辑是幂等的，只要**不用同一个 `--run-id` 重复写**就不会重复。

如果你想让我用官方脚本「重放」一遍做校验，我可以先跑 `--dry-run` 把会写入的内容打出来给你看，确认不重复再决定要不要真写。

---

## 九、版本与文件

| 项 | 值 |
|---|---|
| 版本 | **1.3.5** |
| 仓库 1 | `openclaw-xian/dsh-plugin-pdd-ego` |
| 仓库 2 | `world-geniuses/LanJiaoSkills` → `skill/商品上架/` |
| 本次新增/修改 | `lib/index.mjs`、`scripts/run-concurrent.mjs`、`scripts/run_listing_ego.mjs`、`scripts/pdd_flow_ego.mjs`、`scripts/tools/read_excel.py`、`scripts/tools/xlsx_to_product.py`、`skill/SKILL.md`、`skill/record-listing.mjs`、`skill/product-ledger.mjs`、`docs/素材包出包规范.md`（第 23/24 节） |
| 落账覆盖 | 单条跑 ✅ ｜ 并发批跑 ✅（**都全自动**，店铺名按日志目录推断） ｜ 手工补录 ✅ |

详细技术细节在 `docs/素材包出包规范.md` 的「二十三、问题报告 2026-12-08 处理」和「二十四、落账缺口修复」两节。
