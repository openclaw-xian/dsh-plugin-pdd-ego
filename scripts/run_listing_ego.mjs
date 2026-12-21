// run_listing_ego.mjs —— 上架编排（ego 版），步骤顺序与 run_listing.js 完全一致
// ⓪查重 ①类目页 ②类目 ③主图/标题 ④详情图 ⑤品牌+属性 ⑥规格表 ⑦填值 ⑧预览图 ⑨参考价 ⑨b详情复核 ⑩终校验
// **全程不提交**，跑完打印 validateForm。默认不存草稿（saveDraft:true 才存）。
// ★上架前必须先问用户：店铺、素材包、运费模板（默认模板 or 指定）、是否存草稿、是否允许提交。
import { readFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  log, sleep, connectShop, dismissOverlays, detectCategoryPage, openManualCategoryPicker, searchCategory,
  gotoUrl, clickText,
  goNextToForm, uploadMainImages, waitMainUploads, waitCategoryPickerReady, fillTitle, uploadZoneFast, readDetailZone, fillBrand,
  applyAttributesByCandidates, fillDirectAttrs, fillDateAttrs, fillCompositeAttrs, ensureSpecTable, fillPageOnlyRequired, dumpSizeZone, dumpSizeChart, fillCatalogBuiltinZones, fillSkuRowsAndVerify, fillFullDiscount,
  uploadMissingPreviews, countPreviewCells, setRefPrice, validateForm, readImageCounters, uploadVideo, uploadWhiteBg,
  packagingLabelState, mainImagesState, clearZone, readAllSkuRows, makeStickyMapRow, getScrollMeta,
  checkDuplicate, validateSpecValues, repairSpecMatrix, cleanExtraDetails, openPublishPage, pathSuffixMatch,
  validateListingPayload, commitSpecTail, probeRequiredAttributes, fillSkuRowsCDP, evalLong,
  setFreightTemplate, listFreightTemplates, readFreightTemplate, shotPage,
  submitProduct, verifyListed, waitUntil, probeShop,
} from "./pdd_flow_ego.mjs";
// 简单填值（实时探查 + 逐列映射，支持单维/少行）
import { fillSkuSimple } from "./simple_fill_ego.mjs";
import { mkdirSync } from "node:fs";

// 配置来源，优先级从高到低：
//   1) 内联 globalThis.__PDD_CFG（插件把它塞进 -e 脚本，可按次覆盖字段）
//   2) 环境变量 PDD_CONFIG 指向的 JSON
//   3) 与脚本同目录的 run-config.json
/**
 * ★★ 单条跑也自动落账（落账缺口报告 2026-12-08 后续）
 *   不直接 import record-listing.mjs（它是 CLI，顶层有 process.exit）→ 调底层 product-ledger.mjs
 *   参数：CFG.ledger = { shop, root?, onDraft?, status?, reason?, goodsName? } 或 CFG.shop
 */
/**
 * ★★ 自动推断店铺名（**不再问用户**）
 *   用户选了 space 就已经确定是哪个店了，再问一遍店铺名是多余的。
 *   推断顺序：
 *     1) 显式传了 shop → 用它（供新店铺或要手动对齐时覆盖）
 *     2) listTaskSpaces() 拿 space 的 profileName（如 "pdd鱼越"）
 *     3) 去掉 pdd 前缀 → 去 <root>/商品/ 下匹配目录名（如 "鱼越贴饰"）
 *     4) 都不行 → 用去前缀的 profileName
 */
async function resolveShopName({ spaceId, explicit, ledgerRoot }) {
  const exp = String(explicit || "").trim();
  if (exp) return { shop: exp, how: "explicit" };

  let profileName = "";
  try {
    if (typeof listTaskSpaces === "function") {
      const rows = await listTaskSpaces();
      const me = (rows || []).find((r) => String(r && r.id) === String(spaceId));
      profileName = String((me && me.profileName) || "").trim();
    }
  } catch {}

  // ★ 匹配逻辑抽到 product-ledger.mjs（与并发批跑共用，避免两边不一致）
  try {
    const lib = await import(new URL("../skill/product-ledger.mjs", import.meta.url).href);
    const r = lib.matchShopDir(ledgerRoot, profileName);
    if (!r || !r.shop) return { shop: "", how: "none", profileName };
    return r;
  } catch (e) {
    // 库不可用时回退：只用去前缀的 profileName
  }
  const core2 = String(profileName || "").replace(/^(pdd|PDD)[\s_-]*/i, "").trim();
  return core2 ? { shop: core2, how: "profile_name", profileName } : { shop: "", how: "none", profileName };
}

async function ledgerRecord({ shop, goodsId, goodsName, status, runId, reason, evidence, root }) {
  const lib = await import(new URL("../skill/product-ledger.mjs", import.meta.url).href);
  const R = String(root || lib.resolveLedgerRoot({})).replace(/\\/g, "/");
  const st = await lib.readState(R, shop, goodsId);
  const isReject = String(status) === "审核驳回";
  const isRelist = !isReject && st.lifecycleStatus === "已下架";
  const skill = isReject ? "pdd-platform" : "pdd-ego-listing";
  const action = isReject ? "review-reject" : isRelist ? "relist" : "listing-new";
  const target = isReject ? "平台审核驳回" : isRelist ? "重新上架" : "新链接上架";
  const before = isReject
    ? st.lifecycleStatus && st.lifecycleStatus !== "未知"
      ? st.lifecycleStatus
      : "审核中"
    : isRelist
      ? "已下架"
      : "未上架";
  const rec = await lib.recordResult({
    root: R,
    skill,
    shop,
    goodsId,
    goodsName: String(goodsName || ""),
    action,
    targetId: goodsId,
    target,
    before,
    after: { lifecycleStatus: String(status), verified: true },
    result: isReject ? "failed" : "success",
    runId: String(runId || ""),
    evidence: String(evidence || (reason ? "驳回原因: " + reason : "")),
  });
  return {
    ok: true,
    root: R,
    shop,
    goodsId,
    status: String(status),
    skill,
    action,
    recordId: rec.event && rec.event.eventId ? rec.event.eventId : null,
    duplicate: !!rec.duplicate,
  };
}

const INLINE = (typeof globalThis !== "undefined" && globalThis.__PDD_CFG) || {};
const CONFIG_PATH = String(
  INLINE.configPath || process.env.PDD_CONFIG || fileURLToPath(new URL("./run-config.json", import.meta.url))
);
let CFG = {
  spaceId: null, product: "", saveDraft: false, skipDup: true, freightTemplate: "",
  submitAfterPass: false, allowSubmit: false, shot: false,
};
try {
  const raw = (await readFile(CONFIG_PATH, "utf8")).replace(/^\uFEFF/, "");
  CFG = { ...CFG, ...JSON.parse(raw) };
} catch (e) {
  console.log("[上架] 读配置失败：" + CONFIG_PATH + " — " + String((e && e.message) || e).slice(0, 160));
}
// 内联参数覆盖配置文件，便于一次一跑
// ★★ 落账缺口报告 2026-12-08 后续：**白名单漏了 ledger/shop/fullDiscount/detailMode**
//   实测：传 ledger:{shop:"鱼越测试店",root:"..."} 不生效 → 报「缺店铺名」
//   同理 fullDiscount 也没进白名单 → 工具传的满件折扣也会丢
const _INLINE_KEYS = [
  "spaceId", "product", "saveDraft", "skipDup", "freightTemplate",
  "submitAfterPass", "allowSubmit", "shot",
  "ledger", "shop",                    // 落账
  "fullDiscount", "fullDiscountPieces", // P2-14：满件折扣（默认关闭，显式传才开）
  "detailMode", "builtinDecisions", "builtinCheckboxValue",
  "assetRoots", "allowTakeOver", "shotDir", "sizeChartFill", "sizeChart",
  "progressFile", "dumpPage", "stopAt",
  "forceFreshTab", "retryOnFail",   // ★ 重跑用：强制新 tab / 重试次数
  "submitDialogPolicy",             // ★ 提交弹窗策略：fail（默认）| force
  "skuBatchSize", "cdpFillTimeoutMs", "cdpFill",   // ★ 大表分批 / CDP 填值超时
];
for (const k of _INLINE_KEYS) {
  if (INLINE[k] !== undefined && INLINE[k] !== null && INLINE[k] !== "") CFG[k] = INLINE[k];
}
const SPACE_ID = CFG.spaceId;
const PRODUCT = String(CFG.product || "").trim();
if (!PRODUCT) {
  console.log("[上架] 缺少 product：在 " + CONFIG_PATH + " 里填写，或通过插件参数传入");
  throw new Error("product_required:" + CONFIG_PATH);
}
const SAVE_DRAFT = CFG.saveDraft === true; // 只有显式 saveDraft:true 才存草稿（默认不存）

// ── 按素材包自动解析白底图 / 视频（找不到就跳过，不再写死路径）──
function resolveAssets(productPath) {
  const workDir = String(productPath).replace(/\\/g, "/").replace(/\/work\/product\.json$/, "");
  const base = workDir.split("/").pop() || "";
  const stripped = base.replace(/^[A-Za-z0-9]+-/, "");
  const ROOTS = Array.isArray(CFG.assetRoots) ? CFG.assetRoots.map(String) : [];
  let packName = stripped, packDir = null;
  for (const root of ROOTS) {
    for (const c of [base, stripped]) {
      if (!c) continue;
      if (!packDir && existsSync(root + c)) { packDir = root + c; packName = c; }
    }
    if (packDir) break;
  }
  if (!packDir) packDir = workDir; // 未配置 assetRoots 时就在素材包自身目录里找
  const out = { packName, packDir, exists: existsSync(packDir), whiteBg: null, video: null };
  if (!out.exists) return out;
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let ents = [];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of ents) {
      const full = dir + "/" + ent.name;
      if (ent.isDirectory()) { if (!/^_/.test(ent.name)) walk(full, depth + 1); }
      else {
        if (!out.whiteBg && /白底图/.test(ent.name) && /\.(png|jpe?g)$/i.test(ent.name)) out.whiteBg = full;
        if (!out.video && /\.mp4$/i.test(ent.name) && /视频/.test(full)) out.video = full;
      }
    }
  };
  walk(packDir, 0);
  return out;
}

const ASSETS = resolveAssets(PRODUCT);
if (CFG.whiteBg) ASSETS.whiteBg = String(CFG.whiteBg).replace(/\\/g, "/");
if (CFG.video) ASSETS.video = String(CFG.video).replace(/\\/g, "/");


const T0 = Date.now();
const stamp = () => `[+${((Date.now() - T0) / 1000).toFixed(1)}s]`;

const D = JSON.parse(await readFile(PRODUCT, "utf8"));
const P = D.product;
if (!P.brand) P.brand = "祺讯"; // 数据缺品牌时用默认品牌（与 builder 默认一致）
const DIMS = P.dimensions;
const SKUS = P.skus;
// ★ 维度值数组：支持 N 维（3 维如 颜色分类+厚度+尺寸）
//   原来只算 V0/V1，第 3 维没有值数组 → ⑥ 会报「维度「尺寸」没有值 → 不建规格类型」
const VN = DIMS.map((d) => [...new Set(SKUS.map((s) => String(s[d] ?? "")))]);
const V0 = VN[0] || [];
const V1 = VN[1] || [];
const posix = (p) => String(p || "").replace(/\\/g, "/");
const colorToFile = {};
for (const sk of SKUS) if (!colorToFile[sk[DIMS[0]]]) colorToFile[sk[DIMS[0]]] = posix(sk.preview);
for (const sk of SKUS) sk.preview = posix(sk.preview);
D.main_images = (D.main_images || []).map(posix);
D.detail_images = (D.detail_images || []).map(posix);

// 默认**复用** run-config 里的 spaceId，且**不抢**用户控制权（被接管时报错，不自动新建空间）
const ALLOW_TAKE_OVER = CFG.allowTakeOver === true;
const conn = await connectShop(SPACE_ID, { allowTakeOver: ALLOW_TAKE_OVER });
const SHOT_DIR = String(CFG.shotDir || ((PRODUCT || "").replace(/\\/g, "/").replace(/\/work\/product\.json$/, "") + "/shots"));
try { mkdirSync(SHOT_DIR, { recursive: true }); } catch (e) {}
const SHOT_ON = CFG.shot === true; // 每步截图：显式 shot:true 才开（原版只在末尾拍可选 final.png）
const stepRetry = async (label, fn, times = 2, delayMs = 3000) => {
  let lastErr = null;
  for (let i = 1; i <= times; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      console.log("[上架]", stamp(), label, "失败(" + i + "/" + times + "):", String(e && e.message).slice(0, 140));
      if (i < times) {
        await sleep(delayMs);
        console.log("[上架]", stamp(), label, "→ 重试（页面渲染卡顿时 evaluate 会 15s 超时，等它恢复）");
      }
    }
  }
  throw lastErr;
};

const shot = async (name) => {
  if (!SHOT_ON) return null;
  const r = await shotPage(page, SHOT_DIR, name, { fullPage: false }).catch(() => null);
  if (r && r.ok) console.log("[上架]", stamp(), "\ud83d\udcf7", name, "->", r.path);
  else if (r && !r.ok) console.log("[上架]", stamp(), "\ud83d\udcf7", name, "失败:", String(r.reason || "").slice(0, 80));
  return r;
};
let page = conn.page;

// ★★ 重跑时强制新建标签页（用户 2026-12-08：「只要失败了都重跑」）
//   上一轮失败往往停在脏页面（残留上传状态/弹窗）→ 新建 tab 等于天然清状态
//   不新建时行为不变（仍复用当前 tab）
if (CFG.forceFreshTab === true && conn && conn.task) {
  // ★★ ego 每个 space 有**页面上限 8 个**（连跑多次会撞到）
  //   实测：newPage() 报 "Page budget reached (8/8) in space \"\""
  //   所以强制新 tab 前，**先关掉除当前外的 tab**，释放 budget
  let _closedTabs = 0;
  try {
    const _tabs = (await conn.task.tabs().catch(() => [])) || [];
    if (_tabs.length > 1) {
      for (let i = _tabs.length - 1; i >= 0; i--) {
        const tb = _tabs[i];
        if (!tb) continue;
        if (tb.active) continue; // 保留当前活动页
        try {
          const _p = tb.label ? conn.task.page(tb.label) : await conn.task.adopt(tb.page);
          if (_p) {
            await _p.close();
            _closedTabs++;
          }
        } catch (e) {}
      }
    }
  } catch (e) {}
  try {
    const _freshPage = await conn.task.newPage();
    if (_freshPage) {
      page = _freshPage;
      console.log("[上架]", stamp(), "① 强制新建标签页（已关 " + _closedTabs + " 个旧 tab）= ok");
    }
  } catch (e) {
    console.log(
      "[上架]",
      stamp(),
      "① 新建标签页失败（已关 " + _closedTabs + " 个；继续用当前 tab）=",
      String((e && e.message) || e).slice(0, 90),
    );
  }
}
console.log("[上架]", stamp(), "产品 =", P.title, "| 目标类目 =", P.category, "| 期望 SKU =", SKUS.length);
  console.log("[上架]", stamp(), "素材包 =", JSON.stringify({ pack: ASSETS.packName, exists: ASSETS.exists, 白底图: ASSETS.whiteBg ? "有" : "无", 视频: ASSETS.video ? "有" : "无" }));

try {
  // ⓪a 数据预检（在动浏览器之前拦坏数据；照插件 validateListingPayload）
  {
    const pl = await validateListingPayload(P, D).catch((e) => ({ ok: false, blocking: ["precheck_error:" + String(e.message).slice(0, 80)], warnings: [] }));
    console.log("[上架]", stamp(), "⓪a 数据预检 =", JSON.stringify({ ok: pl.ok, blocking: pl.blocking, warnings: pl.warnings }).slice(0, 300));
    if (!pl.ok) throw new Error("payload_precheck_failed:" + pl.blocking.join(","));
  }

  // ⓪ 查重（填表前门禁；命中同标题就停，交人工决定）
  const SKIP_DUP = CFG.skipDup === true; // 测试可跳过查重（插件等价 PDD_SKIP_DUP=1）
  if (!SKIP_DUP) {
    const dup = await checkDuplicate(page, P.title, SKUS).catch(() => "search_failed");
    console.log("[上架]", stamp(), "⓪ 查重 =", dup);
    if (dup !== "not_found") throw new Error("duplicate_check_failed:" + dup);
  } else {
    console.log("[上架]", stamp(), "⓪ 查重 = (跳过)");
  }

  // ① 打开发布页（直接访问 → 兜底「商品列表 → 发布新商品」；已进表单时走「已在表单」路径）
  const opened = await openPublishPage(conn.task, page);
  page = opened.page;
  const shopState = await probeShop(page).catch(() => ({ loggedOut: true, url: "" }));
  if (shopState.loggedOut) throw new Error("login_required:" + String(shopState.url || ""));
  console.log("[上架]", stamp(), "① 打开发布页 =", JSON.stringify({ how: opened.how, state: opened.state }).slice(0, 220));
  await dismissOverlays(page);

  let kind = await detectCategoryPage(page);
  console.log("[上架]", stamp(), "① 类目页 =", kind.kind, "|", JSON.stringify(kind.evidence).slice(0, 160));
  let onForm = String((kind.evidence || {}).url || "").includes("goods_add") || String(opened.how || "") === "already_on_form";

  // 已在表单 → **不点「修改分类」**，直接重开一张全新类目页重跑（用户口径）
  if (onForm) {
    console.log("[上架]", stamp(), "②b 已在表单 → 直接重开类目页重跑（不点修改分类）");
    await gotoUrl(page, "https://mms.pinduoduo.com/goods/category");
    await waitUntil(async () => {
      const k = await detectCategoryPage(page).catch(() => null);
      const onFormNow = String((k && k.evidence || {}).url || "").includes("goods_add");
      return k && (onFormNow || k.kind !== "unknown") ? k : null;
    }, { timeoutMs: 15000, intervalMs: 400, label: "category-reopen" });
    kind = await detectCategoryPage(page);
    onForm = String((kind.evidence || {}).url || "").includes("goods_add");
    console.log("[上架]", stamp(), "① 类目页(重开) =", kind.kind);
    if (onForm) throw new Error("reopen_still_on_form");
  }
  if (!onForm && kind.kind === "unknown") throw new Error("category_page_unknown");

  if (onForm && kind.kind === "unknown") {
    // 已在表单且类目已核对通过 → 只补主图与标题
    const upF = await uploadZoneFast(page, "商品轮播图", 10, D.main_images.slice(0, 10), { timeoutMs: 240000 });
    console.log("[上架]", stamp(), "②b 主图 =", JSON.stringify(upF));
    const tiF = await fillTitle(page, P.title);
    console.log("[上架]", stamp(), "②b 标题 =", JSON.stringify(tiF));
  } else if (kind.kind === "old") {
    // ② 旧版页：先在类目页选类目，再进表单补主图/标题
    const scOld = await searchCategory(page, P.category, { confirm: true });
    console.log("[上架]", stamp(), "② 旧版-类目 =", JSON.stringify(scOld).slice(0, 200));
    if (!scOld.ok) throw new Error("category_failed_old:" + scOld.reason);
    await waitUntil(
      () => page.evaluate(() => [...document.querySelectorAll("button")].some((b) => b.offsetParent && /下一步/.test(b.innerText || ""))),
      { timeoutMs: 10000, intervalMs: 300, label: "next-button" },
    );
    const hasNext = await page.evaluate(() => [...document.querySelectorAll("button")].some((b) => b.offsetParent && /下一步/.test(b.innerText || "")));
    if (hasNext) {
      await clickText(page, "下一步", { exact: false, timeoutMs: 15000 }).catch(() => {});
      await waitUntil(
        () => page.evaluate(() => (document.body.innerText || "").includes("商品轮播图")),
        { timeoutMs: 20000, intervalMs: 400, label: "form-after-next" },
      );
    }
    const up2 = await uploadZoneFast(page, "商品轮播图", 10, D.main_images.slice(0, 10), { timeoutMs: 240000 });
    console.log("[上架]", stamp(), "③ 旧版-主图 =", JSON.stringify(up2));
    const ti2 = await fillTitle(page, P.title);
    console.log("[上架]", stamp(), "③ 旧版-标题 =", JSON.stringify(ti2));
    const urlOld = await page.url();
    console.log("[上架]", stamp(), "③ 旧版-URL =", urlOld.slice(0, 100));
    if (!urlOld.includes("goods_add")) throw new Error("not_on_form_old");
  } else {
    // ② 新版页：**先发起主图上传（不 await）** → 立刻填标题 → 直接点"手动选择商品分类"（不等推荐卡） → 下一步前收上传
    const t0 = Date.now();
    const uploadPromise = uploadMainImages(page, D.main_images, { capacity: 10, fireAndGo: true });
    const ti = await fillTitle(page, P.title);
    console.log("[上架]", stamp(), "② 标题 =", JSON.stringify(ti), "| 距发起上传", ((Date.now() - t0) / 1000).toFixed(1) + "s");
    // 不要盲等推荐卡：直接点「手动选择商品分类」（内部会"找不到就点查看更多推荐"再轮询）
    let om = await openManualCategoryPicker(page);
    console.log("[上架]", stamp(), "② 手动选类目入口 =", JSON.stringify(om));
    let mu = null;
    if (!om.ok) {
      // 入口还没渲染时，最常见的原因是主图还在处理：先收上传，再重试一次入口（有依据地等，而不是干等）
      mu = await uploadPromise;
      console.log("[上架]", stamp(), "② 主图 =", JSON.stringify(mu), "| 上传总耗时", ((Date.now() - t0) / 1000).toFixed(1) + "s");
      om = await openManualCategoryPicker(page);
      console.log("[上架]", stamp(), "② 手动选类目入口(重试) =", JSON.stringify(om));
    }
    if (!om.ok) throw new Error("category_picker_not_found:" + JSON.stringify(om).slice(0, 160));
    const sc = await searchCategory(page, P.category, { confirm: true });
    console.log("[上架]", stamp(), "② 类目 =", JSON.stringify(sc));
    if (!sc.ok) {
      // ★★ 报告 2026-12-11：**把「可重跑」信息带进错误**
      //   实测：面板为空（seen:[]，等 26.6s）→ 补跑一次就成；
      //   有候选但不匹配 → 需人工。两者都报 category_failed 时 agent 分不清。
      const _code = String(sc.code || '').trim();
      const _retry = sc.retryable === true ? ':retryable' : '';
      throw new Error(
        'category_failed' + _retry + (sc.reason ? ':' + sc.reason : '') +
        (_code ? ' [' + _code + ']' : '') +
        (sc.waitedMs ? ' waited=' + Math.round(Number(sc.waitedMs) / 1000) + 's' : '') +
        (sc.hint ? ' | ' + String(sc.hint).slice(0, 150) : ''),
      );
    }
    // 类目确认后**立刻点下一步**（不为等图而停顿；实测不等上传也能进表单，主图最终由 ④a/⑩ 校验）
    const nx = await goNextToForm(page, { cat: P.category });
    console.log("[上架]", stamp(), "② 进表单 =", JSON.stringify(nx).slice(0, 220));
    if (mu === null) {
      mu = await uploadPromise;
      console.log("[上架]", stamp(), "② 主图 =", JSON.stringify(mu), "| 上传总耗时", ((Date.now() - t0) / 1000).toFixed(1) + "s");
    }
    if (!mu.ok) throw new Error("main_upload_failed:" + JSON.stringify(mu).slice(0, 160));
  await shot("② 表单");
    if (!nx.ok) {
  // ★★ 报告 2026-12-10（问题 B）：**把真实原因带进错误信息**
  //   原来只报 not_on_form，看不出是「卡没点上」还是「下一步被挡」
  const _why = String(nx.reason || '').trim();
  const _note = String(nx.note || '').trim();
  throw new Error('not_on_form' + (_why ? ':' + _why : '') + (_note ? ' | ' + _note.slice(0, 140) : ''));
}
    const catNow = nx.category || nx.categoryRaw || "";
    if (!pathSuffixMatch(catNow, P.category)) {
      // ★ B15：类目可能被平台「推荐使用以下分类（更符合平台规则）」面板改掉
      //   这里不直接报错，先**重选一次**（平台偶发，重选多数情况能纠正）
      console.log("[上架]", stamp(), "② 类目不一致（可能被推荐面板改掉）=", String(catNow).slice(0, 60), "→ 重选一次");
      const sc2 = await searchCategory(page, P.category, { confirm: true }).catch((e) => ({ ok: false, err: String(e.message).slice(0, 80) }));
      const nx2 = await goNextToForm(page, { cat: P.category }).catch((e) => ({ ok: false, err: String(e.message).slice(0, 80) }));
      const cat2 = String((nx2 && (nx2.category || nx2.categoryRaw)) || "");
      console.log("[上架]", stamp(), "② 重选结果 =", JSON.stringify({ sc: !!sc2.ok, onForm: !!nx2.ok, category: cat2.slice(0, 50) }).slice(0, 200));
      if (!pathSuffixMatch(cat2, P.category)) {
        throw new Error("category_mismatch_on_form_after_retry:" + cat2);
      }
      console.log("[上架]", stamp(), "② 重选后类目回读 ok =", cat2.slice(0, 40));
    } else {
      console.log("[上架]", stamp(), "② 表单类目回读 ok =", String(nx.category || "").slice(0, 40));
    }
  }
  const gid = (page.url && (await page.url()).match(/goods_id=(\d+)/) || [])[1];
  await dismissOverlays(page);

  // ④ 详情图
  const DETAIL_MODE = String(CFG.detailMode || "batch").toLowerCase() === "strict" ? "strict" : "batch";
  const _DETAIL_TIMEOUT = 420000;
  const _DETAIL_OPTS = { timeoutMs: _DETAIL_TIMEOUT, waitMs: 240000, detailMode: DETAIL_MODE };

  // ★★ 详情图整组失败 → **自动重试一次**（不重开页面，避免丢已填内容）
  //   实测（风格报告 2026-12-08）：连跑同一个包多次时，0/14 全失败 且耗时涨到 290s（正常 37s）
  //   原因是残留 tab / 上传状态，清 tab 后重跑就恢复 → 这里把「清区域 + 滚动 + 重试」自动化，只试一次
  const _detailBad = (r) => {
    if (!r) return false;
    const ok = Number(r.okCount || 0);
    const want = Number(r.want || 0);
    const failed = Number(r.failedCount || 0);
    return want > 0 && ok < want && failed > 0;
  };

  let dz = await uploadZoneFast(page, "商品详情", 50, D.detail_images, _DETAIL_OPTS);
  console.log("[上架]", stamp(), "④ 详情图 =", JSON.stringify(dz));

  if (_detailBad(dz)) {
    const _ok0 = Number((dz && dz.okCount) || 0);
    console.log(
      "[上架]",
      stamp(),
      "④ ⚠️ 详情图未完成 " + _ok0 + "/" + Number((dz && dz.want) || 0) + " → " + (_ok0 === 0 ? "清区域后" : "增量") + "重试一次",
    );
    try {
      // 一张都没上传成功 → 先清空该区域（清残留）；部分成功则不清，走增量
      if (_ok0 === 0) {
        const _cl = await clearZone(page, "商品详情", 50).catch(() => null);
        console.log("[上架]", stamp(), "④ 已清空详情区域 =", JSON.stringify(_cl && _cl.state).slice(0, 160));
        await sleep(1200);
      }
      // 滚到详情图区域中心（避免在视口外点不到）
      await page
        .evaluate(() => {
          const norm = (e) => ((e && (e.innerText || e.textContent)) || "").replace(/\s+/g, " ").trim();
          const el = [...document.querySelectorAll("*")].filter(
            (e) => e.offsetParent && /商品详情/.test(norm(e)) && norm(e).length < 240,
          )[0];
          if (el) el.scrollIntoView({ block: "center" });
        })
        .catch(() => {});
      await sleep(1500);
      await dismissOverlays(page).catch(() => {});
    } catch (e) {
      console.log("[上架]", stamp(), "④ 重试前准备失败（忽略）=", String((e && e.message) || e).slice(0, 120));
    }
    dz = await uploadZoneFast(page, "商品详情", 50, D.detail_images, _DETAIL_OPTS);
    console.log("[上架]", stamp(), "④ 详情图(重试) =", JSON.stringify(dz));
  }

  if (dz && dz.failedCount > 0) {
    console.log("[上架]", stamp(), "④ ⚠️ 详情图仍有上传失败项（平台偶发，计数器会虚高）=", JSON.stringify(dz.failedImgs));
    console.log("[上架]", stamp(), "④ ⚠️ 建议：这一轮跑完后若 ⑩ 的 detail_images 判 fail，直接重跑该店（顺序不会错）");
  }
  await shot("④ 详情图");

  // ④a 包装标签图：必须为 0（有残留就清空）；主图计数用两套文案独立核对
  {
    const mi = await mainImagesState(page).catch(() => null);
    let pl = await packagingLabelState(page).catch(() => null);
    console.log("[上架]", stamp(), "④a 主图计数 =", JSON.stringify(mi), "| 包装标签图 =", JSON.stringify(pl));
    if (pl && pl.uploaded > 0) {
      const cl = await clearZone(page, "包装标签图", pl.total || 10);
      pl = cl.state || (await packagingLabelState(page).catch(() => null));
      console.log("[上架]", stamp(), "④a 已清空包装标签图 =", JSON.stringify(cl), "→", JSON.stringify(pl));
    }
  }

  // ④b 商品视频（自动解析：素材包里没有视频就跳过）
  const VIDEO_ZONES = ASSETS.video ? [{ zone: "商品视频", file: ASSETS.video }] : [];
  for (const vz of VIDEO_ZONES) {
    const t0 = Date.now();
    const r = await uploadVideo(page, vz.zone, vz.file, { timeoutMs: 420000 });
    console.log(
      "[上架]",
      stamp(),
      "④b " + vz.zone + " =",
      JSON.stringify({ ok: r.ok, already: r.already, how: r.how, reason: r.reason, secs: Math.round((Date.now() - t0) / 1000), state: r.state })
    );
  }
  if (!VIDEO_ZONES.length) console.log("[上架]", stamp(), "④b 商品视频 = (素材包无视频，跳过)");

  // ④c 白底图（自动解析：素材包里没有白底图就跳过）
  {
    if (!ASSETS.whiteBg) {
      console.log("[上架]", stamp(), "④c 白底图 = (素材包无白底图，跳过)");
    } else {
      const t0 = Date.now();
      const r = await uploadWhiteBg(page, ASSETS.whiteBg, { timeoutMs: 180000 });
      console.log("[上架]", stamp(), "④c 白底图 =", JSON.stringify({ ok: r.ok, already: r.already, reason: r.reason, secs: Math.round((Date.now() - t0) / 1000), state: r.state }));
      await shot("④c 白底图");
    }
  }

  // ⑤ 品牌 + 属性
  // ★ 品牌偶发选不上（实测 店铺C 有一次变成「无品牌/无注册商标」）→ 最多 3 次重试
  let br = { ok: false, value: null };
  for (let bi = 1; bi <= 3; bi++) {
    br = await fillBrand(page, P.brand).catch((e) => ({ ok: false, err: String(e.message).slice(0, 60) }));
    if (br && br.ok && String(br.value || "") === String(P.brand)) break;
    console.log("[上架]", stamp(), "⑤ 品牌尝试 " + bi + " 未达成（" + String((br && br.value) || "") + "）→ 重试");
    await sleep(900);
  }
  console.log("[上架]", stamp(), "⑤ 品牌 =", JSON.stringify(br));

  // ★ L1（上架层报告 2026-12-05）：这些是已知的纯文本属性（直接填，不开下拉）
//   但更通用的做法在下面：下拉候选失败后自动回退文本直填（型号/生产日期/批准文号等）
const DIRECT = new Set(["厚度", "平方克重", "重量", "型号", "保质期", "化妆品批准文号", "货号", "商品货号"]);
  // ★★ L4 修正：生产日期必须进 direct，才能被 DATE_KEYS 分流到 fillDateAttrs
  //   （上一版把它从 DIRECT 删了，结果又回到下拉开路 → got:null）
  DIRECT.add("生产日期");
  // ★ L4（上架层报告 2026-12-05）：日期类属性走日历（readOnly + 选择时间）
  // ★ L4 修正：保质期是**文本**（天数），不是日历属性 → 从日期组移除
  const DATE_KEYS = /(生产日期|上市日期|制造日期|批准日期|到期日期)/;
  const drop = {};
  const direct = {};
  // ★★ 出包报告2 2026-12-09（P0-2）：**复合属性单独走**
  //   read_excel 会把 `尺寸-长/宽/厚` 合成 dict：{"尺寸": {"长":"800","宽":"100","厚":"15"}}
  //   这类不能进普通下拉流程（那里只会往第一个框写一个值）
  const compositePairs = [];
  for (const [k, arr] of Object.entries(P.attributes || {})) {
    if (arr && typeof arr === "object" && !Array.isArray(arr)) {
      compositePairs.push({ label: k, subs: arr });
    } else {
      (DIRECT.has(k) ? direct : drop)[k] = arr;
    }
  }
  const ar = await applyAttributesByCandidates(page, drop);

  // ★ 复合属性填值（按 placeholder 对应 长/宽/厚）
  if (compositePairs.length) {
    const _cp = await fillCompositeAttrs(page, compositePairs).catch((e) => ({
      ok: false,
      error: String((e && e.message) || e).slice(0, 150),
    }));
    console.log("[上架]", stamp(), "⑤ 复合属性 =", JSON.stringify(_cp).slice(0, 420));
  }

  // ★★ v1.1.89（用户 2026-12-05）：**动态必填**——填了「产地」之后才出现「是否为特殊用途化妆品」
  //   而且属性区滚动后会被虚拟卸载（实测滚到规格区后 querySelectorAll 返回 0 项）
  //   → 填完一轮属性后：滚回属性区 → 重扫 → 补填，循环最多 3 轮
  for (let _rnd = 1; _rnd <= 3; _rnd++) {
    // 滚回属性区（保证 DOM 已挂载）
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="beast-core-form-item"][id^="basic.propertys."]');
      if (el) el.scrollIntoView({ block: "center" });
    }).catch(() => {});
    await sleep(600);
    const _req = await fillPageOnlyRequired(page, {
      skipLabels: ["化妆品批准文号"],
    }).catch(() => []);
    const _ok = (_req || []).filter((x) => x && x.ok);
    console.log("[上架]", stamp(), "⑤ 动态必填第" + _rnd + "轮 =", JSON.stringify(_req || []).slice(0, 400));
    if (!_ok.length) break;
  }

  // ★ L1：下拉候选失败的（可能是文本控件被当成下拉）→ 自动回退文本直填
  try {
    const _failed = [...new Set([
      ...((ar && ar.missing) || []).map((x) => (typeof x === 'string' ? x : x && x.label)),
      ...((ar && ar.failed) || []).map((x) => (typeof x === 'string' ? x : x && x.label)),
    ].filter(Boolean))];
    if (_failed.length) {
      const _retry = _failed
        .map((label) => ({ label, value: String(((drop || {})[label] || [])[0] || '') }))
        .filter((x) => x.value);
      if (_retry.length) {
        const _df2 = await fillDirectAttrs(page, _retry).catch(() => null);
        console.log('[上架]', stamp(), '⑤ 文本属性回填 =', JSON.stringify(_df2 || {}).slice(0, 260));
      }
    }
  } catch (e) {}
  console.log(
  "[上架]",
  stamp(),
  "⑤ 下拉属性 =",
  JSON.stringify({
    ok: ar.ok,
    filled: (ar.results || []).filter((x) => x.ok).length,
    needReview: ar.needReview.map((x) => x.label),
    // ★ 页面没这个属性的（不是没填完）→ 单独列出，不再逐条打日志
    skippedNotOnPage: (ar.skippedNotOnPage || []).map((x) => x.label),
  }),
);
  const _directPairs = Object.entries(direct).map(([label, arr]) => ({ label, value: String((arr && arr[0]) || "") }));
  // ★ L4：日期类单独走日历
  const _datePairs = [];
  const _textPairs = [];
  for (const p of _directPairs) (DATE_KEYS.test(p.label) ? _datePairs : _textPairs).push(p);
  const df = await fillDirectAttrs(page, _textPairs);
  if (_datePairs.length) {
    const _ddate = await fillDateAttrs(page, _datePairs).catch(() => null);
    console.log('[上架]', stamp(), '\u2464 日期属性 =', JSON.stringify(_ddate || {}).slice(0, 260));
  }
  // ⑤b 品牌复核（属性下拉的打开/关闭可能误点改掉品牌，实测会被改成别的品牌）
  {
    const bv = await page
      .evaluate(() => {
        const inp = [...document.querySelectorAll("input")].filter((i) => i.offsetParent).find((i) => /请输入品牌名称搜索/.test(i.placeholder || ""));
        return inp ? inp.value : null;
      })
      .catch(() => null);
    if (bv !== String(P.brand)) {
      console.log("[上架]", stamp(), "⑤b 品牌被改动(" + bv + ") → 重设为", P.brand);
      const rb = await fillBrand(page, P.brand).catch((e) => ({ ok: false, err: String(e.message).slice(0, 60) }));
      console.log("[上架]", stamp(), "⑤b 品牌重设 =", JSON.stringify(rb).slice(0, 140));
    } else {
      console.log("[上架]", stamp(), "⑤b 品牌复核 = ok(" + bv + ")");
    }
  }
  {
    const pr = await probeRequiredAttributes(page).catch(() => ({ requiredCount: 0, missing: [] }));
    console.log("[上架]", stamp(), "⑤ 必填属性探测 =", JSON.stringify({ requiredCount: pr.requiredCount, missing: pr.missing }).slice(0, 240));
  }
  console.log("[上架]", stamp(), "⑤ 直填属性 =", JSON.stringify(df));
  await shot("⑤ 属性");

  // ⑤c 运费模板（★上架前必须先问用户：用店铺默认模板，还是指定某个模板）
  {
    const FREIGHT = String(CFG.freightTemplate ?? "").trim();
    if (FREIGHT === "__ASK__") {
      const L = await listFreightTemplates(page).catch(() => ({ options: [] }));
      console.log("[上架]", stamp(), "⑤c ⏸ 上架前待确认：本店可用运费模板 =", JSON.stringify(L.options || []).slice(0, 500));
      throw new Error("ask_user_before_listing:freight_template");
    }
    if (!FREIGHT) {
      const cur = await readFreightTemplate(page).catch(() => null);
      console.log("[上架]", stamp(), "⑤c 运费模板 = (未指定 → 保持店铺当前/默认)", JSON.stringify(cur));
    } else {
      const ft = await setFreightTemplate(page, FREIGHT);
      console.log("[上架]", stamp(), "⑤c 运费模板 =", JSON.stringify({ want: FREIGHT, ok: ft.ok, got: ft.got, mode: ft.mode, attempt: ft.attempt }).slice(0, 240));
      if (!ft.ok) {
        console.log("[上架]", stamp(), "⑤c 该店可用模板 =", JSON.stringify(ft.options || []).slice(0, 400));
        throw new Error("freight_template_failed:" + String(ft.got || "unknown"));
      }
      await shot("⑤c 运费模板");
    }
  }

  // ⑤d 类目自带区块（如「颜色分类」主色+备注、「厚度」勾选/值）——通用探测后填充，不建规格类型
  // ★ 只把「有值」的维度交给自带区：某个维度在素材包里没值 → 不传 → 脚本不会去填/勾选那个区
  const DIM_HAVE = [];
  const DIM_HAVE_VALS = [];
  for (let i = 0; i < DIMS.length; i++) {
    const vals = ((VN[i] || [])).filter((x) => String(x || "").trim());
    if (!vals.length) {
      console.log("[上架]", stamp(), "⑤d 维度「" + DIMS[i] + "」没有值 → 跳过对应自带区");
      continue;
    }
    DIM_HAVE.push(DIMS[i]);
    DIM_HAVE_VALS.push(vals);
  }
  // ★ 自带区字段（sku 里不属于 dimensions 的那些键，如 颜色分类/厚度）
  //   ⑤d 需要它们才能填类目自带的规格区块；否则会报 unmatched 让用户决定
  {
    const _SKU0 = (SKUS[0] || {});
    const _SKU_STD = new Set([
      "preview", "stock", "group_price", "single_price", "code", "goods_code",
      "img", "image", "sku_id",
    ]);
    for (const k of Object.keys(_SKU0)) {
      if (DIM_HAVE.includes(k) || DIMS.includes(k) || _SKU_STD.has(k)) continue;
      const vals = [...new Set(SKUS.map((x) => String(x[k] ?? "").trim()).filter(Boolean))];
      if (vals.length) {
        DIM_HAVE.push(k);
        DIM_HAVE_VALS.push(vals);
        // ★ B17：这些是「规格/属性字段」，不一定是自带区（只有命中的才是）
        console.log("[上架]", stamp(), "⑤d 规格字段「" + k + "」= ", JSON.stringify(vals).slice(0, 120));
      }
    }
  }


  // ★ 临时诊断（服饰）：dump 尺码区结构，弄清「中国码 S/M/L/XL/2XL/3XL」怎么点
  if (DIM_HAVE.includes("尺码") || (P.dimensions || []).includes("尺码")) {
    const _sz = await dumpSizeZone(page).catch((e) => ({ err: String(e.message).slice(0, 80) }));
    try {
      console.log("[上架]", stamp(), "⑤d 尺码诊断已写入 _size_dump.json");
    } catch (e) {}
    console.log("[上架]", stamp(), "⑤d 尺码区诊断 =", JSON.stringify(_sz).slice(0, 3000));
  }
    // ★ 测试开关：CFG.stopAt === "5d" → 只测到规格区就停（不跑完整流程）
    // ★ dump 尺码表（勾完码数后出现）
    try {
      // 先滚到尺码表区域 + 等它渲染（勾完码数后异步出现）
      await page.evaluate(() => {
        const t = (document.body.innerText || "").replace(/\s+/g, " ");
        const el = [...document.querySelectorAll("*")].find((e) => e.offsetParent && /尺码表/.test(e.innerText || "") && (e.innerText || "").length < 3000);
        if (el) el.scrollIntoView({ block: "center" });
      }).catch(() => {});
      await sleep(2500);
      const _ch = await dumpSizeChart(page).catch((e) => ({ err: String(e.message).slice(0, 80) }));
      console.log("[上架]", stamp(), "⑤d 尺码表诊断 =", JSON.stringify(_ch).slice(0, 500));
    } catch (e) {}
    if (String(CFG.stopAt || "") === "5d") {
      // dump 整页文本 + 所有 table（找尺码表）
      await sleep(2500);
      try {
        const _info = await page.evaluate(() => {
          const t = (document.body.innerText || "").replace(/\s+/g, " ");
          const tbls = [...document.querySelectorAll("table")].filter((x) => x.offsetParent).map((x) => (x.innerText || "").replace(/\s+/g, " ").slice(0, 200));
          return { bodyLen: t.length, hasChart: /尺码表/.test(t), tables: tbls.slice(0, 5), tail: t.slice(-1500) };
        }).catch((e) => ({ err: String(e.message) }));
        console.log("[上架]", stamp(), "⑤d 页面信息已写入 _page_info.json");
      } catch (e) {}
      console.log("[上架]", stamp(), "⑤d ★ stopAt=5d → 到此为止，不继续跑");
      process.exit(0);
    }

  const builtin = await fillCatalogBuiltinZones(page, DIM_HAVE, DIM_HAVE_VALS, P.attributes || {}, CFG.builtinDecisions || {}, {
    checkboxValue: CFG.builtinCheckboxValue || "auto",   // 默认填值（填了平台会自动勾上）
  }).catch((e) => ({ err: String(e.message).slice(0, 90) }));
  console.log("[上架]", stamp(), "⑤d 自带区块 =", JSON.stringify(builtin).slice(0, 700));
  // 探测到但无法自动匹配的自带区 → **必须先问用户**（不做静默决定）
  if (Array.isArray(builtin.unmatched) && builtin.unmatched.length && CFG.builtinAsk !== "skip") {
    const list = builtin.unmatched.map((z) => ({ 标签: z.label, 形态: z.shape, 占位: z.ph }));
    console.log("[上架]", stamp(), "⑤d ⚠️ 有自带区无法自动匹配，需要用户决定：");
    console.log("[上架]", stamp(), JSON.stringify(list, null, 1));
    throw new Error(
      "builtin_needs_user_decision:" +
        JSON.stringify(list) +
        " —— 请在 run-config.json 的 builtinDecisions 里指定映射，例如 {\"" +
        (list[0] && list[0].标签) +
        "\": \"颜色\"} 或 \"ignore\"；确认后再跑",
    );
  }

  // ⑥ 规格表
  // 维度名对齐页面规格类型名：Excel 常写「颜色分类/尺寸分类」，页面下拉只有「颜色/尺寸」
const DIM_PAGE = DIMS.map((d) => String(d || "").replace(/分类$/, "").trim()).filter(Boolean);
// 用 ⑤d 的**实时探测结果**决定哪些维度由类目自带区承载（不再写死 placeholder）
const BUILTIN_FILLED = (builtin && builtin.filled) || {};
const BUILTIN_LABELS = Object.values(BUILTIN_FILLED)
  .filter((x) => x && Array.isArray(x.filled) && x.filled.length > 0)   // ★ 没填进去就不算覆盖
  .map((x) => (x && x.label) || "")
  .filter(Boolean);
const coveredByBuiltin = (dim) => {
  // 同义词判断（颜色分类 ≈ 颜色 ≈ 花色…），但**同义组里只允许一个**维度被自带区承载：
  //   实测 dims=['颜色分类','颜色'] 时旧逻辑把「颜色」也算被覆盖 → build=[] 不建规格类型 → FAIL
  const norm = (x) => String(x || '').replace(/\s+/g, '');
  const sim = (a, b) => {
    const x = norm(a);
    const y = norm(b);
    if (!x || !y) return false;
    if (x === y) return true;
    return (x.length >= 2 && y.includes(x)) || (y.length >= 2 && x.includes(y));
  };
  const base = norm(dim);
  // 找出 dims 里与当前维度同义的全部维度；若有多个，只有「最长」那个（如颜色分类）由自带区承载
  const group = (DIM_PAGE || []).filter((d) => sim(d, base));
  if (group.length > 1) {
    const winner = group.slice().sort((a, b) => norm(b).length - norm(a).length)[0];
    if (norm(winner) !== base) return false;
  }
  return BUILTIN_LABELS.some((lab) => sim(lab, base));
};
const SPEC_IDX = [];
for (let i = 0; i < DIM_PAGE.length; i++) {
  const d = DIM_PAGE[i];
  if (coveredByBuiltin(d)) continue;               // 已由自带区承载 → 不建规格类型
  const vals = VN[i] || [];   // ★ 支持 N 维
  if (!Array.isArray(vals) || vals.filter((x) => String(x || "").trim()).length === 0) {
    console.log("[上架]", stamp(), "⑥ 维度「" + d + "」没有值 → 不建规格类型");
    continue;                                       // ★ 素材包里该维度没值 → 不新增规格类型
  }
  SPEC_IDX.push(i);
}
const SPEC_DIMS = SPEC_IDX.map((i) => DIM_PAGE[i]);
const SPEC_VALS = SPEC_IDX.map((i) => VN[i] || []);   // ★ 支持 N 维
// ★ B16：期望行数 = **所有维度**取值数的乘积（3 维时不能只算 V0×V1）
//   例：颜色分类 2 × 厚度 2 × 尺寸 2 = 8（旧写法只算 2×2=4 → 日志误导）
const SPEC_EXPECT = VN.reduce((acc, arr, i) => acc * Math.max(1, (arr || []).length), 1);
console.log("[上架]", stamp(), "⑥ 规格维度 =", JSON.stringify({ page: DIM_PAGE, build: SPEC_DIMS, expectRows: SPEC_EXPECT }));
// ★ 素材包规格区没值（无维度）或全部由自带区承载 → 无需新增规格类型，直接跳过 ⑥
let spec = { ok: true, skipped: true };
if (SPEC_DIMS.length > 0) {
spec = await stepRetry("⑥ 规格表", () => ensureSpecTable(page, SPEC_DIMS, SPEC_VALS, { expectRows: SPEC_EXPECT }).then((r) => {
  if (!r || !r.ok) {
    // ★★ 2026-12-21：原来 `spec_table_not_ok:""`（reason 缺省）→ 空串完全看不出什么是失败
    const d = (r && r.diagnostics) || {};
    const _msg = {
      reason: (r && r.reason) || "unknown",
      expect: r && r.expect,
      got: d.got,
      rounds: d.rounds,
      groups: d.groups,
      failedCount: d.failedCount,
      failed: d.failed,
    };
    throw new Error("spec_table_not_ok:" + JSON.stringify(_msg).slice(0, 800));
  }
  return r;
}));
  console.log("[上架]", stamp(), "⑥ 规格表 ok =", spec.ok, "| matrix =", JSON.stringify(spec.matrix), "| rounds =", spec.rounds);
  if (spec.logLines) console.log("[上架]", stamp(), "⑥ 规格值写入 =", JSON.stringify(spec.logLines).slice(0, 900));
      await shot("⑥ 规格表");
  if (!spec.ok) throw new Error("spec_table_failed");
} else {
  console.log("[上架]", stamp(), "⑥ 规格表 = (跳过：素材包无规格维度)");
}

  // ⑦ 填 12 行
  // ★ B21：⑤d 填完自带区后，平台**异步重建** SKU 表格。
  //   表格行数没到齐就开始 CDP 填值 → 只能填到当前渲染的那几行（实测 4 行只填 2 行）
  {
    // ★★ B21：⑤d 里的厚度/颜色输入框需要**失焦**才提交，
    //   不失焦则平台不重建 SKU 表格（实测等 15s 表格仍只有 2 行，跑完后才变 4 行）
    // ★ 必须用**真实鼠标**点空白处：page.evaluate 里的 blur()/body.click() 是合成事件，React 不响应
    //   （实测：不点空白 → 价格表一直 2 行；⑨ 填参考价时真实 blur 后才变 4 行）
    {
      const _pos = await page
        .evaluate(() => {
          const n = (e) => (e && (e.innerText || e.textContent) ? String(e.innerText || e.textContent).replace(/\s+/g, " ").trim() : "");
          const vis = (e) => !!(e && e.offsetParent);
          // 找页面上安全的空白点（优先「商品说明/图片要求」这类纯文字元素）
          const safe = [...document.querySelectorAll("div,span,p")].filter(
            (e) => vis(e) && !e.querySelector("input,button,textarea") && n(e).length > 0 && n(e).length < 40,
          );
          const el = safe.find((e) => /\u5546\u54c1\u8f6e\u64ad\u56fe|\u56fe\u7247\u8981\u6c42|\u8bf7\u586b\u5199|\u53c2\u8003\u4ef7/.test(n(e)));
          const t = el || safe[Math.floor(safe.length / 2)];
          if (!t) return null;
          t.scrollIntoView({ block: "center" });
          const r = t.getBoundingClientRect();
          return { x: Math.round(r.x + Math.min(20, r.width / 2)), y: Math.round(r.y + r.height / 2) };
        })
        .catch(() => null);
      if (_pos) {
        await page.mouse.click(_pos.x, _pos.y, { label: "blur-before-7" }).catch(() => {});
        console.log("[上架]", stamp(), "⑦ 前真实鼠标点空白触发 blur =", JSON.stringify(_pos));
      }
    }
    await sleep(1200);

    const _wantRows = Number(SPEC_EXPECT) || SKUS.length;
    const _t0 = Date.now();
    let _lastN = -1;
    while (Date.now() - _t0 < 30000) {
      _lastN = await page
        .evaluate(() => [...document.querySelectorAll("tbody tr")].filter((tr) => tr.offsetParent).length)
        .catch(() => 0);
      if (_lastN >= _wantRows) break;
      await sleep(300);
    }
    console.log("[上架]", stamp(), "⑦ 表格就绪 =", _lastN + "/" + _wantRows);
  }

  // 默认走 CDP 一次性（插件同算法、速度快 ~2-4 倍）；失败自动退回 Node 逐行
  const USE_CDP_FILL = CFG.cdpFill !== false;
  const t7 = Date.now();
  let fr;
  if (false) {   // 简单填法暂时禁用：CDP 已支持单维（见 fillSkuRowsCDP 的 _single）
    const _r = await fillSkuSimple(page, P);
    fr = { ok: _r.ok, writes: _r.wrote || 0, covered: _r.covered || 0, okRows: _r.okCount || 0, stockSum: _r.stockSum || 0, why: _r.why || null };
    console.log("[上架]", stamp(), "⑦ 简单填值（单维）=", JSON.stringify(_r).slice(0, 400));
  } else if (USE_CDP_FILL) {
    // ★★ 出包报告5 2026-12-10（P0）：**大表分批填值**
    //   实测：108 行→ CDP 一次性写完约 147s（能过）；144 行→ 超 180s 超时
    //   → 退回 fillSkuRowsAndVerify（逐行 evaluate）→ 页面渲染进程已卡死 → 每次 evaluate 等 15s
    //   → 288 次 × 15s ≈ 72 分钟「无进展」（CPU 近 0）。
    //   修法：**按批写**（默认 48 行/批），每批一次 evaluate，不会把渲染主线程压死。
    // ★★ v1.4.6（用户质疑后修正）：**默认不分批**
    //   `fillSkuRowsCDP` 的设计是「**边滚边填**」（stepFn 里当场 setVal），
    //   一次滚动就能填完全表 —— 分批会把「滚动量」乘以批数（3 批 = 3 倍）。
    //   实测：144 行分 3 批 = 633s；一次性只需 ~200s。
    //   所以分批只作为「极端大表」的手动开关（skuBatchSize 显式传），默认 300 行以下不分批。
    const SKU_BATCH = Math.max(10, Number(CFG.skuBatchSize || 300));
    const BIG_TABLE = SKUS.length > SKU_BATCH;
    if (BIG_TABLE) {
      console.log(
        "[上架]", stamp(),
        "⑦ 大表分批填值 =", SKUS.length, "行 /", SKU_BATCH, "行每批 · 共",
        Math.ceil(SKUS.length / SKU_BATCH), "批",
      );
      const _merged = {
        method: "cdp_batched", covered: 0, ok: 0, writes: 0, stockSum: 0, img: 0,
        bad: [], batches: 0, failedBatches: [],
      };
      for (let _i = 0; _i < SKUS.length; _i += SKU_BATCH) {
        const _part = SKUS.slice(_i, _i + SKU_BATCH);
        const _partP = { ...P, skus: _part };
        _merged.batches += 1;
        const _pr = await fillSkuRowsCDP(page, _partP, { timeoutMs: Number(CFG.cdpFillTimeoutMs || 300000) }).catch((e) => ({
          ok: false, err: String((e && e.message) || e).slice(0, 80),
        }));
        if (_pr && _pr.ok) {
          _merged.covered += Number(_pr.covered) || 0;
          _merged.ok += Number(_pr.ok) || 0;
          _merged.writes += Number(_pr.writes) || 0;
          _merged.stockSum += Number(_pr.stockSum) || 0;
          _merged.img += Number(_pr.img) || 0;
          if (Array.isArray(_pr.bad)) _merged.bad.push(..._pr.bad.slice(0, 3));
        } else {
          _merged.failedBatches.push({ n: _merged.batches, err: String((_pr && (_pr.err || _pr.bad)) || "").slice(0, 60) });
        }
        console.log(
          "[上架]", stamp(),
          "⑦ 批次", _merged.batches + "/" + Math.ceil(SKUS.length / SKU_BATCH),
          "= rows", Math.min(_i + SKU_BATCH, SKUS.length) + "/" + SKUS.length,
          "· covered", _merged.covered, "· 库存", _merged.stockSum,
        );
        await sleep(900);   // 给渲染进程喘口气
      }
      _merged.expected = SKUS.reduce((a, s2) => a + (Number(s2.stock) || 0), 0);
      fr = _merged;
      if (_merged.failedBatches.length) {
        console.log("[上架]", stamp(), "⑦ ⚠️ 有批次失败 =", JSON.stringify(_merged.failedBatches).slice(0, 300));
      }
    } else {
      // ★ 实测：108 行 147s，144 行线性外推 ~196s → 180s 不够，提到 300s
      const cdp = await fillSkuRowsCDP(page, P, { timeoutMs: Number(CFG.cdpFillTimeoutMs || 300000) }).catch((e) => ({ ok: false, err: e.message }));
      if (cdp && cdp.ok) {
        fr = { ...cdp, method: "cdp_one_shot" };
      } else {
        const _errTxt = String((cdp && (cdp.err || cdp.bad)) || "");
        console.log("[上架]", stamp(), "⑦ ⚠️ CDP 填值未通过（", _errTxt.slice(0, 80), "）");
        // ★ 渲染卡死（renderer stopped responding / timed out）时**不要逐行重填**（会慢到独立无法完成）
        if (/renderer stopped responding|timed out|Target closed|disconnected/i.test(_errTxt)) {
          throw new Error("render_timeout_need_fresh_tab:" + _errTxt.slice(0, 120));
        }
        fr = await fillSkuRowsAndVerify(page, P);
        fr.method = "node_stepping_fallback";
      }
    }
  } else {
    fr = await fillSkuRowsAndVerify(page, P);
    fr.method = "node_stepping";
  }

  // ★★ B21：平台会在填值过程中**重建 SKU 表格**（实测：⑤d 后表格 2 行，
  //   填完值后才变 4 行）。所以不能只填一轮 → 没覆盖齐就**补填**（最多 3 轮）
  {
    const _expect = Number(fr.expected) || SKUS.reduce((a, s2) => a + (Number(s2.stock) || 0), 0);
    let _try = 0;
    while ((Number(fr.stockSum) || 0) < _expect && _try < 3) {
      _try++;
      await sleep(2500);
      const _rowsNow = await page
        .evaluate(() => [...document.querySelectorAll("tbody tr")].filter((tr) => tr.offsetParent).length)
        .catch(() => 0);
      const _again = await fillSkuRowsCDP(page, P, { timeoutMs: 120000 }).catch(() => null);
      const _sum = _again && Number(_again.stockSum) ? Number(_again.stockSum) : 0;
      console.log(
        "[上架]", stamp(), "⑦ 补填第", _try, "轮 = 表格", _rowsNow, "行 · covered", (_again && _again.covered) || 0,
        "· 库存", _sum + "/" + _expect,
      );
      if (_again && (_again.covered || 0) >= SKUS.length) {
        fr = { ..._again, method: (fr.method || "") + "+refill" };
        break;
      }
      if (_sum > (Number(fr.stockSum) || 0)) fr = { ...fr, ..._again, method: (fr.method || "") + "+refill" };
      else break;   // 再填也不涨 → 停
    }
  }

  fr.wallMs = Date.now() - t7;
  console.log("[上架]", stamp(), "⑦ 填值 =", JSON.stringify(fr), "| 库存合计=" + fr.stockSum + "/" + fr.expected);
  // ★ 验证：⑦ 之后尺码表有没有被 SKU 填写污染
  try {
    const _chartAfter = await page.evaluate(() => {
      const norm = (e) => ((e && (e.innerText || e.textContent)) || "").replace(/\s+/g, " ").trim();
      const vis = (e) => !!(e && e.offsetParent);
      const tb = document.querySelector("[data-dsh-chart]");
      if (!tb) return { err: "chart_table_gone" };
      const rows = [];
      for (const tr of [...tb.querySelectorAll("tr")].filter(vis)) {
        const cells = [...tr.querySelectorAll("td,th")];
        if (cells.length < 2) continue;
        const sz = norm(cells[0]);
        if (!/^(XXS|XS|S|M|L|XL|2XL|3XL|4XL|5XL|6XL)$/.test(sz)) continue;
        const vals = cells.flatMap((c) => [...c.querySelectorAll("input")].filter(vis).filter((i) => i.type !== "checkbox").map((i) => String(i.value || "").trim())).filter(Boolean);
        rows.push({ size: sz, vals });
      }
      return { rows };
    }).catch((e) => ({ err: String(e.message) }));
    console.log("[上架]", stamp(), "⑦ 之后尺码表 =", JSON.stringify((_chartAfter || {}).rows || _chartAfter).slice(0, 300));
  } catch (e) {}

  await shot("⑦ 填值");

  // ⑧ 预览图 + ⑧b 正向核验

// ★★ B21：表格在 ⑧/⑧ 之后才重建到全部行（实测：⑦ 时 2 行，⑩ 时 4 行）
//   → ⑧b 后检查一次：若之前只填了部分行，这里补填
{
  const _exp2 = Number(fr.expected) || SKUS.reduce((a, s2) => a + (Number(s2.stock) || 0), 0);
  if ((Number(fr.stockSum) || 0) < _exp2) {
    const _rowsAfter8 = await page
      .evaluate(() => [...document.querySelectorAll("tbody tr")].filter((tr) => tr.offsetParent).length)
      .catch(() => 0);
    console.log("[上架]", stamp(), "⑧b 表格行数 =", _rowsAfter8, "· 已填库存", fr.stockSum + "/" + _exp2, "→ 补填");
    const _again2 = await fillSkuRowsCDP(page, P, { timeoutMs: 120000 }).catch(() => null);
    if (_again2 && (Number(_again2.stockSum) || 0) > (Number(fr.stockSum) || 0)) {
      fr = { ...fr, ..._again2, method: (fr.method || "") + "+after8" };
      console.log("[上架]", stamp(), "⑧b 补填 = covered", _again2.covered, "· 库存", _again2.stockSum + "/" + _exp2);
    } else {
      console.log("[上架]", stamp(), "⑧b 补填无效果 =", JSON.stringify(_again2 && { covered: _again2.covered, stockSum: _again2.stockSum }));
    }
  }
}
  const pv = await stepRetry("⑧ 预览图", () => uploadMissingPreviews(page, P, { colorToFile }));
  console.log("[上架]", stamp(), "⑧ 预览图 =", JSON.stringify(pv));
  await shot("⑧ 预览图");
  const cp = await countPreviewCells(page, P);
  console.log("[上架]", stamp(), "⑧b 正向核验 =", JSON.stringify({ total: cp.total, withImg: cp.withImg, missing: cp.missing.length, sample: cp.missing.slice(0, 3) }));

  // ⑨ 参考价
  // ⑨c 满件折扣（默认 9.9 折；可配 fullDiscount / fullDiscountPieces）
  // ★★ P2-14（问题报告 2026-12-08）：**默认关闭**。
  //   原默认 9.9 折（满 2 件）会直接改成交价（实测 29.9 → 29.60），
  //   属于「隐式改价」，且「上架前必问 6 项」里没有它。
  //   要开必须**显式**传 fullDiscount（如 9.9）。
  const _fdRaw = CFG.fullDiscount;
  const FD = _fdRaw === undefined || _fdRaw === null || _fdRaw === false ? null : Number(_fdRaw);
  if (FD) {
    const fd = await fillFullDiscount(page, FD, { pieces: Number(CFG.fullDiscountPieces || 2) }).catch((e) => ({ ok: false, err: String(e.message).slice(0, 80) }));
    console.log("[上架]", stamp(), "⑨c 满件折扣 =", JSON.stringify(fd));
  }
  const rp = await setRefPrice(page, P.ref_price);
  console.log("[上架]", stamp(), "⑨ 参考价 =", JSON.stringify(rp));
  await shot("⑨ 参考价");

  // ⑨b 详情区复核/补传
  let z = await readDetailZone(page);
  console.log("[上架]", stamp(), "⑨b 详情区 =", `计数器 ${z.counter} / 容器 ${z.containers} / 期望 ${D.detail_images.length}`);
  // 判据用「真图数」而不是计数器：计数器会把「上传失败」占位也算进 N/50（实测显示 14/50 但只有 13 张真图）
  // 按用户口径：**不做兜底重传**（详情图批量提交后只看复核结果，不自动清空重传）
  if ((z.realImgs || 0) < D.detail_images.length || (z.failed || 0) > 0) {
    console.log(
      "[上架]", stamp(),
      "⑨b ⚠️ 详情区不齐（真图 " + (z.realImgs || 0) + "/" + D.detail_images.length + "，失败标记 " + (z.failed || 0) + "）—— 已关闭自动兜底，请人工确认",
    );
  }
  // 多出来的图：逐张删残留（插件 ⑨b 下半段）
  if (z.containers > D.detail_images.length) {
    const cl = await cleanExtraDetails(page, D.detail_images.length).catch((e) => ({ removed: 0, err: String(e.message).slice(0, 80) }));
    z = cl.state || (await readDetailZone(page));
    console.log("[上架]", stamp(), "⑨b 删残留 =", JSON.stringify(cl).slice(0, 160), "→", `计数器 ${z.counter} / 容器 ${z.containers}`);
  }

  // ⑩ 终校验

  const vf = await validateForm(page, { ...P, main_images: D.main_images || [], detail_images: D.detail_images || [], _assets: { whiteBgExpected: !!ASSETS.whiteBg, videoExpected: !!ASSETS.video } }, { builtDims: SPEC_DIMS });
  console.log("[上架]", stamp(), "⑩ validateForm allPass =", vf.allPass, "| anyFail =", vf.anyFail);
  await shot("⑩ 终校验");
  for (const c of vf.checks) console.log("     [" + (c.status === "pass" ? "pass" : "FAIL") + "] " + c.name + ": " + String(c.value).slice(0, 64));

  // ★ 落账用：提交结果要提到块外（提交块里的 sub/st 是局部变量）
  let SUBMITTED = null;      // { success, goodsId, ... }
  let BACK_STATUS = null;    // 如「销售中」
  let GOODS_ID_FINAL = gid;

  // ⑪ 可选提交：两个开关都要显式打开——allowSubmit（插件层授权）与 submitAfterPass（本次运行授权）
  const ALLOW_SUBMIT = CFG.allowSubmit === true;
  if (CFG.submitAfterPass === true && !ALLOW_SUBMIT) {
    console.log("[上架]", stamp(), "⑪ 已跳过提交：submitAfterPass=true 但 allowSubmit 未开启");
  }
  if (CFG.submitAfterPass === true && ALLOW_SUBMIT) {
    if (!vf.allPass) throw new Error("submit_blocked_validation_failed");
    console.log("[上架]", stamp(), "⑪ 提交授权已确认（allPass=true）→ 点「提交并上架」");
    // ★★ 报告 2026-12-10：传弹窗策略（默认 fail —— 不自动点「继续提交」）
    const _dlgPolicy = String(CFG.submitDialogPolicy || 'fail');
    const sub = await submitProduct(page, vf, { dialogPolicy: _dlgPolicy });
    console.log("[上架]", stamp(), "⑪ 提交结果 =", JSON.stringify(sub).slice(0, 400));
    // ★ 被弹窗阻断时，把真实原因单独打一行，不让人去猜
    if (sub && sub.blocked && sub.dialog) {
      console.log("[上架]", stamp(), "⑪ ⚠️ 提交被弹窗阻断 =", String(sub.dialog.text || '').slice(0, 300));
      console.log("[上架]", stamp(), "⑪ 弹窗按钮 =", JSON.stringify(sub.dialog.buttons || []).slice(0, 200));
      console.log("[上架]", stamp(), "⑪ 弹窗策略 =", _dlgPolicy, "（需要强制继续时传 submitDialogPolicy=force）");
    }
    if (!sub || !sub.success) throw new Error("submit_failed:" + JSON.stringify(sub || {}).slice(0, 120));
    SUBMITTED = sub;
    const gid2 = (sub && sub.goodsId) || gid;
    if (gid2) {
      GOODS_ID_FINAL = gid2;
      const st = await verifyListed(page, gid2).catch((e) => ({ status: "unknown", error: String(e.message).slice(0, 80) }));
      console.log("[上架]", stamp(), "⑪b 后台状态 =", JSON.stringify(st).slice(0, 260));
      if (st && st.status) BACK_STATUS = String(st.status);
    }
  }

  // 保存草稿（不提交）
  if (SAVE_DRAFT) {
    const saved = await page.evaluate(() => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const el = [...document.querySelectorAll("button, [role=button], span, div, a")].find(
        (e) => e.offsetParent && !e.children.length && norm(e.textContent) === "保存草稿"
      );
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    if (saved) {
      await page.mouse.click(saved.x, saved.y, { label: "save draft" });
      await sleep(6000);
      const toast = await page.evaluate(() => {
        const t = (document.body.innerText || "").replace(/\s+/g, " ");
        return (t.match(/(保存成功|草稿保存成功|保存失败)/) || [])[1] || null;
      });
      console.log("[上架]", stamp(), "★ 已保存草稿 =", toast);

      // 关掉「保存成功」弹窗（按 button 角色找，并验证消失），否则会挡住后续所有点击
      for (let k = 0; k < 3; k++) {
        const alive = await page.evaluate(() => (document.body.innerText || "").includes("保存成功"));
        if (!alive) break;
        const b = await page.evaluate(() => {
          const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
          const btns = [...document.querySelectorAll("button, [role=button]")].filter(
            (x) => x.offsetParent && /确定|知道了/.test(norm(x.innerText))
          );
          if (!btns.length) return null;
          const el = btns[btns.length - 1];
          el.scrollIntoView({ block: "center" });
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        });
        if (!b) break;
        await page.mouse.click(b.x, b.y, { label: "dismiss save toast" });
        await sleep(1500);
      }
      console.log("[上架]", stamp(), "★ 保存弹窗已关闭 =", !(await page.evaluate(() => (document.body.innerText || "").includes("保存成功"))));
    }
  }


  // ★ 调试：dump 整页信息（找尺码表等）
  if (String(CFG.dumpPage || "") === "1") {
    try {
      await sleep(2000);
      const _info = await page.evaluate(() => {
        const t = (document.body.innerText || "").replace(/\s+/g, " ");
        const tables = [...document.querySelectorAll("table")].filter((x) => x.offsetParent).map((x) => ({
          txt: (x.innerText || "").replace(/\s+/g, " ").slice(0, 300),
          inputs: [...x.querySelectorAll("input")].filter((i) => i.offsetParent).length,
        }));
        const i = t.indexOf("尺码表");
        return {
          bodyLen: t.length,
          hasChart: i >= 0,
          around: i >= 0 ? t.slice(Math.max(0, i - 80), i + 500) : "",
          tableCount: tables.length,
          tables: tables.slice(0, 8),
          sizeSegs: (() => {
            const out = [];
            let k = 0;
            while (out.length < 8) {
              const j = t.indexOf("尺码", k);
              if (j < 0) break;
              out.push(t.slice(Math.max(0, j - 30), j + 100));
              k = j + 2;
            }
            return out;
          })(),
        };
      }).catch((e) => ({ err: String(e.message) }));
      console.log("[上架]", stamp(), "dumpPage 已写入 _page_full.json");
    } catch (e) {}
  }
  // ★★ ⑬ 落账：单条跑也自动落（提交成功 → 落；仅存草稿 → 默认不落，除非 ledger.onDraft=true）
  {
    const LC = CFG.ledger === false ? null : CFG.ledger || {};
    const _gid = GOODS_ID_FINAL || gid;
    if (!LC || LC === false) {
      // 未配置落账 → 不打扰
    } else if (!_gid) {
      console.log('[上架]', stamp(), '⑭ 落账跳过 = 拿不到 goods_id');
    } else {
      // 先算 root（推断店铺名要用它去读 商品/）
      let _root = String(LC.root || '').trim();
      if (!_root) {
        try {
          const _lib0 = await import(new URL('../skill/product-ledger.mjs', import.meta.url).href);
          _root = _lib0.resolveLedgerRoot({});
        } catch (e) {}
      }
      // ★自动推断店铺名（不再要求用户传）
      const _si = await resolveShopName({ spaceId: SPACE_ID, explicit: (LC && LC.shop) || CFG.shop, ledgerRoot: _root });
      if (!_si.shop) {
        console.log('[上架]', stamp(), '⑭ 落账跳过 = 推断不出店铺名', JSON.stringify(_si).slice(0, 200));
      } else if (!(SUBMITTED && SUBMITTED.success) && LC.onDraft !== true) {
        console.log('[上架]', stamp(), '⑭ 落账跳过 = 未提交（只存草稿）。要记草稿请传 ledger.onDraft=true');
      } else {
        try {
          const _status = String(LC.status || (SUBMITTED && SUBMITTED.success ? BACK_STATUS || '审核中' : '草稿'));
          const _runId = String(LC.runId || ('listing-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + _gid));
          const _rec = await ledgerRecord({
            shop: _si.shop,
            goodsId: String(_gid),
            goodsName: String((LC.goodsName || P.title || '')).trim(),
            status: _status,
            runId: _runId,
            reason: LC.reason,
            evidence: LC.evidence || CFG.product || '',
            root: _root,
          });
          console.log('[上架]', stamp(), '⑭ 落账 =', JSON.stringify({ ..._rec, shopHow: _si.how }).slice(0, 340));
        } catch (e) {
          // ★ 落账失败**不阻断上架**，但要显式输出
          console.log('[上架]', stamp(), '⑭ 落账失败 =', String((e && e.message) || e).slice(0, 200));
        }
      }
    }
  }

  console.log("[上架]", stamp(), "★ 未提交 · 草稿 goods_id =", gid || "(见 URL)");
  console.log("[上架]", stamp(), "URL =", await page.url());
  if (CFG.shotDir || CFG.shot === true) {
    const fp = await shotPage(page, SHOT_DIR, "final", { fullPage: true }).catch(() => null);
    if (fp && fp.ok) console.log("[上架]", stamp(), "\ud83d\udcf7 final(fullPage) ->", fp.path);
    else console.log("[上架]", stamp(), "\ud83d\udcf7 final 截图失败:", String((fp && fp.reason) || "unknown").slice(0, 90), "（ego 截图要求窗口不最小化）");
  }
} catch (e) {
  console.log("[上架] FAIL:", String(e.message).slice(0, 300));
}
