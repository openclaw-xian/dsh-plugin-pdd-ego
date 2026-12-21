// pdd_flow_ego.mjs —— 拼多多上架流程的 ego 移植版
// 设计原则：**函数名、步骤顺序、校验语义与 pdd_flow.js / run_listing.js 保持一致**，
// 只把执行层从 Playwright 换成 ego（taskSpace / page / mouse / keyboard / setInputFiles）。
// 绝不提交；只填空 + 校验。

export const log = (...a) => console.log("[上架]", ...a);

let __mk = 0;
/** 生成唯一 data-ego 标记（避免多次调用时同一标记匹配到多个 input）*/
const mk = (prefix) => `ego-${prefix}-${++__mk}`;

// ─────────────────────────── 基础工具
/**
 * 容错跳转：ego 的 goto 默认只等 load（15s），重 SPA 会抛 PageNavigationTimeoutError；
 * 且 ego 的 goto 选项只认 waitUntil（传 timeoutMs 会报 Invalid parameters）。
 * 策略：先带 waitUntil 试 → 失败再不带选项试 → 仍失败也继续（导航通常已提交）。
 */
export async function gotoUrl(page, url) {
  const u = String(url);
  try {
    await page.goto(u, { waitUntil: "domcontentloaded" });
  } catch (e1) {
    try {
      await page.goto(u);
    } catch (e2) {
      // 导航可能已提交，继续
    }
  }
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  await sleep(1500);
  return await page.url().catch(() => u);
}

// _restore_block.js —— 重建被误删的基础/页面函数（插入到 pdd_flow_ego.mjs 的 gotoUrl 之后）

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 轮询到条件为真再继续，替代固定 sleep。
 *
 * `check` 返回真值即视为完成（返回值会带回来）；超时返回 ok:false 与最后一次结果，
 * 由调用方决定是报错还是降级，避免"白等固定秒数"。
 */
export async function waitUntil(check, { timeoutMs = 30000, intervalMs = 250, label = "" } = {}) {
  const started = Date.now();
  let value = null;
  while (Date.now() - started < timeoutMs) {
    value = await check().catch(() => null);
    if (value) return { ok: true, waitedMs: Date.now() - started, value, label };
    await sleep(intervalMs);
  }
  return { ok: false, waitedMs: Date.now() - started, value: null, label };
}

/** 页面上是否出现某段文本 */
export async function hasText(page, text) {
  return page.evaluate((t) => (document.body.innerText || "").replace(/\s+/g, " ").includes(t), text);
}

/** 点某个文本元素（可信鼠标） */
export async function clickText(page, text, { exact = true, timeoutMs = 15000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pos = await page.evaluate(
      ({ t, ex }) => {
        const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
        const vis = (e) => !!(e && e.offsetParent);
        const hits = [...document.querySelectorAll("button, [role=button], a, span, div")]
          .filter((el) => vis(el) && !el.children.length)
          .filter((el) => (ex ? norm(el.textContent) === t : norm(el.textContent).includes(t)));
        if (!hits.length) return null;
        const el = hits[hits.length - 1];
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      },
      { t: text, ex: exact }
    );
    if (pos) {
      await page.mouse.click(pos.x, pos.y, { label: "click " + String(text).slice(0, 12) });
      return true;
    }
    await sleep(500);
  }
  return false;
}

/** 按坐标点某选择器（先滚进视口；ego 的 page.click 不会自动滚动） */
export async function clickSelector(page, sel) {
  const pos = await page.evaluate((s) => {
    const el = [...document.querySelectorAll(s)].find((e) => e.offsetParent);
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, sel);
  if (!pos) return false;
  await page.mouse.click(pos.x, pos.y, { label: "click sel" });
  return true;
}

/** 读图区计数器 */
export async function readImageCounters(page) {
  return page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const t = norm(document.body.innerText);
    const out = [];
    const re = /([^\n]{0,20}?)(?:已上传\s*(\d+)\s*\/\s*(\d+)\s*张?|上传图片\s*\(\s*(\d+)\s*\/\s*(\d+)\s*\))/g;
    let m;
    while ((m = re.exec(t))) out.push({ ctx: norm(m[1]).slice(-20), up: Number(m[2] ?? m[4]), total: Number(m[3] ?? m[5]) });
    return out;
  });
}

/** 识别类目页形态：old=有搜索框；new=有商品主图+下一步 */
export async function detectCategoryPage(page) {
  const ev = await page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const t = norm(document.body.innerText);
    return {
      title: document.title,
      url: location.href.slice(0, 120),
      searchBox: !!document.querySelector('input[placeholder*="关键词搜索分类"]'),
      hasMainImage: t.includes("商品主图"),
      hasNext: t.includes("下一步"),
      hasManualEntry: t.includes("手动选择商品分类"),
      bodyLen: t.length,
    };
  });
  let kind = "unknown";
  if (ev.searchBox) kind = "old";
  else if (ev.hasMainImage && ev.hasNext) kind = "new";
  return { kind, evidence: ev };
}

/** 分段后缀匹配（与插件 pathSuffixMatch 同义） */
export function pathSuffixMatch(cand, target) {
  const seg = (x) => String(x || "").split(">").map((v) => v.replace(/\s+/g, " ").trim()).filter(Boolean);
  const a = seg(cand);
  const b = seg(target);
  if (!a.length || !b.length || a.length > b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[a.length - 1 - i] !== b[b.length - 1 - i]) return false;
  return true;
}

/** 打开「手动选择商品分类」弹窗（插件 openManualCategoryPicker 同义） */
export async function openManualCategoryPicker(page, { timeoutMs = 25000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = { ok: false, how: "button_not_found" };
  while (Date.now() < deadline) {
    const r = await page.evaluate(() => {
      const vis = [...document.querySelectorAll("*")].filter((e) => e.offsetParent);
      if (vis.some((e) => e.tagName === "INPUT" && /关键词搜索分类/.test(e.placeholder || ""))) {
        return { ok: true, how: "already_open" };
      }
      const btns = vis.filter((e) => e.tagName === "BUTTON" && /手动选择商品分类/.test(e.innerText || ""));
      if (btns.length) {
        btns[0].scrollIntoView({ block: "center" });
        btns[0].click();
        return { ok: true, how: "clicked" };
      }
      const t = (document.body.innerText || "").replace(/\s+/g, " ");
      if (/暂无推荐的分类|点击手动选择分类/.test(t)) {
        const pickBtn = vis.filter((e) => e.tagName === "BUTTON" && /^\s*选择分类\s*$/.test((e.innerText || "").trim()));
        if (pickBtn.length) {
          pickBtn[0].scrollIntoView({ block: "center" });
          pickBtn[0].click();
          return { ok: true, how: "clicked_pick_category" };
        }
      }
      const more = vis.filter((e) => {
        const t2 = (e.innerText || "").replace(/\s+/g, " ").trim();
        return /查看更多推荐/.test(t2) && t2.length < 30;
      });
      if (more.length) {
        more[more.length - 1].scrollIntoView({ block: "center" });
        more[more.length - 1].click();
        return { ok: false, how: "expanded_more" };
      }
      return { ok: false, how: "nothing_to_click" };
    });
    if (r.ok) {
      // 等「选择分类」弹窗真正出来（搜索框可见）再继续，而不是固定等 3.5s
      if (r.how === "clicked") {
        await waitUntil(
          () => page.evaluate(() => !!document.querySelector('input[placeholder*="关键词搜索分类"]')),
          { timeoutMs: 8000, intervalMs: 250, label: "category-picker-open" },
        );
      }
      return r;
    }
    last = r;
    await sleep(800);
  }
  return last;
}

/** 选类目（插件 searchCategory 同义）：真实输入 → li[class*=searchItem] → 分段后缀匹配 → 已选分类复核 → 确认 */
export async function searchCategory(page, categoryText, { keyword = "", timeoutMs = 25000, confirm = false } = {}) {
  const target = String(categoryText || "").replace(/\s*>\s*/g, " > ").trim();
  if (!target) return { ok: false, reason: "empty_category" };
  const leaf = target.split(">").pop().trim();
  // ★ 叶子名常带斜杠（如「桌布/台布」），搜索框只认前面的主词 → 取第一个词
  //   实测关键词带斜杠会报 search_input_not_applied（搜不出结果）
  const _cleanKw = (x) => String(x || '').split(/[\/、,，|]+/)[0].trim();
  const kw = keyword ? _cleanKw(keyword) : _cleanKw(leaf);

  let box = null;
  {
    const dl = Date.now() + 12000;
    while (Date.now() < dl) {
      box = await page.evaluate(() => {
        const el = [...document.querySelectorAll("input")].find((i) => i.offsetParent && /关键词搜索分类/.test(i.placeholder || ""));
        if (!el) return null;
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      });
      if (box) break;
      await sleep(600);
    }
  }
  if (!box) {
    return {
      ok: false,
      reason: "search_box_not_found",
      code: "category_picker_not_open",
      retryable: true,   // ★ 实测：点了「手动选商品分类」但弹窗没出来，属偶发
      step: "②",
      hint: "分类弹窗没打开（等 12s）→ 平台偶发，补跑一次即可",
    };
  }

  let typedOk = false;
  for (let attempt = 1; attempt <= 3 && !typedOk; attempt++) {
    await page.mouse.click(box.x, box.y, { label: "focus category search" });
    await sleep(300);
    await page.keyboard.press("Control+a").catch(() => {});
    await page.keyboard.press("Backspace").catch(() => {});
    await sleep(150);
    await page.keyboard.insertText(kw);
    await sleep(900);
    typedOk = await page.evaluate((v) => {
      const el = [...document.querySelectorAll("input")].find((i) => i.offsetParent && /关键词搜索分类/.test(i.placeholder || ""));
      return !!(el && (el.value || "").includes(v));
    }, kw);
    if (!typedOk) {
      box = await page.evaluate(() => {
        const el = [...document.querySelectorAll("input")].find((i) => i.offsetParent && /关键词搜索分类/.test(i.placeholder || ""));
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      });
      if (!box) break;
    }
  }
  if (!typedOk) return { ok: false, reason: "search_input_not_applied", keyword: kw };

  const _t0 = Date.now();   // ★ 报告 2026-12-11：记录等待时长（区分「面板为空」和「真不匹配」）
  const deadline = Date.now() + timeoutMs;
  let strict = [];
  let seen = [];
  while (Date.now() < deadline) {
    await sleep(700);
    const r = await page.evaluate((t) => {
      const items = [...document.querySelectorAll("li[class*=searchItem], li[class*=SearchItem]")].filter((e) => e.offsetParent);
      const seg = (x) => String(x || "").split(">").map((v) => v.replace(/\s+/g, " ").trim()).filter(Boolean);
      const ts = seg(t);
      const texts = items.map((e) => (e.textContent || "").replace(/\s+/g, " ").trim());
      const isHit = (x) => {
        const a = seg(x);
        // ★ C1（报告 2026-12-04）：支持叶子名 —— 只要一方是另一方的后缀即可
        //   原来要求「候选段数 ≤ 目标段数」→ cat='墙贴'（1 段）vs 候选 3 段 → 永远不匹配
        if (!a.length || !ts.length) return false;
        const _isSuffix = (x, y) => {
          const A = x.map((p) => String(p).trim());
          const B = y.map((p) => String(p).trim());
          const n = Math.min(A.length, B.length);
          for (let i = 1; i <= n; i++) if (A[A.length - i] !== B[B.length - i]) return false;
          return true;
        };
        if (!_isSuffix(a, ts)) return false;
        for (let i = 0; i < a.length; i++) if (a[a.length - 1 - i] !== ts[ts.length - 1 - i]) return false;
        return true;
      };
      return { exact: texts.filter(isHit), all: [...new Set(texts)] };
    }, target);
    strict = r.exact;
    seen = r.all;
    if (strict.length) break;
  }
  // ★★ 报告 2026-12-11：**让失败原因可判别**
  //   实测：9 条同批同流程，7 条 4.6~6.4s 拿到 10 个候选；2 条等满 26.6s **候选为空**。
  //   两者都报 no_exact_match → agent 分不清是偶发还是真配置错。
  //   现在：面板为空 → retryable:true + code:category_panel_empty；有候选但不匹配 → retryable:false。
  if (!strict.length) {
    const _waitedMs = Date.now() - _t0;
    const _empty = (seen || []).length === 0;
    return {
      ok: false,
      reason: "no_exact_match",
      code: _empty ? "category_panel_empty" : "category_not_found",
      retryable: _empty,
      step: "②",
      waitedMs: _waitedMs,
      seen,
      hint: _empty
        ? "平台推荐面板偶发为空（等 " + Math.round(_waitedMs / 1000) + "s 无候选）→ **补跑一次即可**，不是配置问题"
        : "有 " + seen.length + " 个候选但没有与目标完全匹配的 → 需人工确认类目名/路径",
    };
  }
  if (strict.length > 1) {
    return {
      ok: false,
      reason: "ambiguous_exact_match(" + strict.length + ")",
      code: "category_ambiguous",
      retryable: false,   // 多个命中 → 需人工选
      step: "②",
      waitedMs: Date.now() - _t0,
      seen,
      hint: "命中 " + strict.length + " 个候选 → 需人工选定类目",
    };
  }

  const clicked = await page.evaluate((t) => {
    const seg = (x) => String(x || "").split(">").map((v) => v.replace(/\s+/g, " ").trim()).filter(Boolean);
    const el = [...document.querySelectorAll("li[class*=searchItem], li[class*=SearchItem]")]
      .filter((e) => e.offsetParent)
      .find((e) => {
        const a = seg((e.textContent || "").replace(/\s+/g, " ").trim());
        const b = seg(t);
        if (!a.length || a.length > b.length) return false;
        for (let i = 0; i < a.length; i++) if (a[a.length - 1 - i] !== b[b.length - 1 - i]) return false;
        return true;
      });
    if (!el) return false;
    el.scrollIntoView({ block: "center" });
    el.click();
    return true;
  }, target);
  if (!clicked) return { ok: false, reason: "click_failed", seen };
  // 页面上可能残留上一轮的选择，所以必须等到「已选分类」**与目标匹配**才算选中，
  // 不能只等这段文本出现。
  const readCategory = () => page.evaluate(() => {
    const t = document.body.innerText || "";
    const m = t.match(/已选分类\s*([^\n]{0,80})/);
    return m ? m[1].replace(/\s+/g, " ").trim() : null;
  });
  const readbackWait = await waitUntil(async () => {
    const raw = await readCategory();
    if (!raw) return null;
    const normalized = raw.replace(/\s*>\s*/g, " > ").trim();
    return pathSuffixMatch(normalized, target) ? raw : null;
  }, { timeoutMs: 8000, intervalMs: 250, label: "category-selected" });
  const readback = readbackWait.value || await readCategory();
  const chosenNorm = readback ? readback.replace(/\s*>\s*/g, " > ").trim() : null;
  if (!pathSuffixMatch(chosenNorm, target)) return { ok: false, reason: "selected_mismatch", chosen: chosenNorm, seen };

  let confirmed = null;
  if (confirm) {
    // ★ FIX(2026-12-04 回归)：确认按钮必须 DOM click —— 弹窗底部常在视口外（实测 vh=524、按钮 y≈527），
    //   坐标点击会静默失败，弹窗不关、类目没提交，随后 goNextToForm 把弹窗「取消」掉 → 页面变成
    //   「暂无推荐的分类」，流程卡死。点完还要校验弹窗是否真的关了，没关就重试。
    for (let _try = 0; _try < 3 && !confirmed; _try++) {
      const _r = await page
        .evaluate(() => {
          const vis = (e) => !!(e && e.offsetParent);
          const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
          let btns = [...document.querySelectorAll("button")].filter((b) => vis(b) && /^\s*确认\s*$/.test(norm(b.innerText)));
          if (!btns.length) btns = [...document.querySelectorAll("button")].filter((b) => vis(b) && norm(b.innerText).includes("确认发布该类商品"));
          if (!btns.length) return null;
          const el = btns[btns.length - 1];
          el.scrollIntoView({ block: "center" });
          el.click();
          return norm(el.innerText);
        })
        .catch(() => null);
      if (!_r) break;
      await sleep(1200);
      const stillOpen = await page
        .evaluate(() => {
          const t = document.body.innerText || "";
          return t.includes("选择商品分类") && t.includes("已选分类");
        })
        .catch(() => false);
      if (!stillOpen) { confirmed = _r; break; }
      console.log('[上架] ② 分类确认弹窗未关闭，DOM click 重试第', _try + 1, '次');
    }
    await sleep(1200);
  }
  return { ok: true, chosen: chosenNorm, leaf, seen, confirmed };
}

/** 点「下一步」进表单并等表单骨架就绪 */
export async function goNextToForm(page, { timeoutMs = 30000, cat = '' } = {}) {
  // ★ FIX(2026-12-04)：残留的「选择商品分类」弹窗会盖住表单。
  //   该弹窗底部按钮常在视口外（实测 vh=524、按钮 y=527），坐标点击永远打不中 →
  //   必须用 DOM click 关掉，否则「下一步」点了也没反应。
  for (let _i = 0; _i < 3; _i++) {
    const _closed = await page
      .evaluate(() => {
        const n = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
        const modal = [...document.querySelectorAll('div')]
          .filter((e) => e.offsetParent && n(e).includes('选择商品分类') && n(e).includes('已选分类'))
          .sort((a, b) => n(a).length - n(b).length)[0];
        if (!modal) return null;
        const btn = [...modal.querySelectorAll('button')].filter((b) => b.offsetParent).find((b) => n(b) === '取消');
        if (btn) { btn.click(); return 'cancel'; }
        return 'no_cancel';
      })
      .catch(() => null);
    if (!_closed) break;
    console.log('[上架] ② 关闭残留的「选择商品分类」弹窗:', _closed);
    await sleep(1200);
  }

  // ★★ B15：平台偶发「推荐使用以下分类」面板，它会**取代**「下一步」按钮 →
  //   光重试点下一步没用，必须**先点面板里符合目标的那个分类卡**
  //
  // ★★ 报告 2026-12-10（问题 B）：抽成函数。原来只点一次卡，
  //   之后重试全是瞎点「下一步」—— 面板还在的话点多少次都不会生效。
  const _pickReco = async () => {
    const _reco = await page
      .evaluate((wantCat) => {
        const n = (e) => (e && (e.innerText || e.textContent) ? String(e.innerText || e.textContent).replace(/\s+/g, ' ').trim() : '');
        const vis = (e) => !!(e && e.offsetParent);
        const body = n(document.body);
        if (!/(推荐使用以下分类|更符合平台规则)/.test(body)) return null;
        const leaf = String(wantCat || '').split('>').pop().trim();
        // 找面板里的分类卡（含目标叶子名的可点元素）
        const cands = [...document.querySelectorAll('div,li,label,span')].filter((e) => {
          if (!vis(e)) return false;
          const t = n(e);
          if (!t || t.length > 120) return false;
          if (!leaf || !t.includes(leaf)) return false;
          // 只要最小的那个（避免点到整个容器）
          return ![...e.children].some((c) => n(c).includes(leaf));
        });
        // ★★ P0-1（问题报告 2026-12-08）：叶子名是子串的兄弟类目会被误选
        //   （「墙贴」⊂「背景墙贴」、「墙贴」⊂「软包墙贴」、「墙贴」⊂「儿童玩具墙贴」）
        //   实测：目标「墙贴」被改成「背景墙贴」，重试也不行 → category_mismatch_on_form_after_retry
        //   修法：按「卡片路径 vs 目标路径」的重合度排序，不取第一个子串命中项
        const _normPath = (x) => String(x || '').replace(/\s*>\s*/g, '>').replace(/\s+/g, '');
        const wantNorm = _normPath(wantCat);
        const _score = (x) => {
          const sn = _normPath(x);
          if (sn === wantNorm) return 0;          // 完全相等
          if (wantNorm.endsWith(sn)) return 1;    // 目标路径的后缀
          if (sn.endsWith(leaf)) return 2;        // 仅叶子同名
          return 3;
        };
        cands.sort((a, b) => _score(n(a)) - _score(n(b)) || n(a).length - n(b).length);
        const el = cands[0];
        if (!el) return { found: false, leaf };
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { found: true, leaf, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: n(el).slice(0, 60) };
      }, String(cat))
      .catch(() => null);
    if (_reco && _reco.found) {
      console.log('[上架] ② 检测到「推荐使用以下分类」面板 → 点选目标分类:', _reco.text);
      await page.mouse.click(_reco.x, _reco.y, { label: 'reco-pick' }).catch(() => {});
      await sleep(1500);
      return { picked: true, text: _reco.text };
    }
    if (_reco) console.log('[上架] ② 检测到推荐面板但找不到目标分类「' + _reco.leaf + '」');
    return { picked: false };
  };

  // 首次点卡
  await _pickReco();

  // ★ B15：平台偶发「推荐使用以下分类 / 没有满意的推荐结果？手动选择商品分类」面板，
  //   直接点「下一步」会被它挡住 → 先等面板消失 / 再重试点几次
  const _waitReco = await waitUntil(
    async () =>
      page
        .evaluate(() => {
          const n = (x) => (x || '').replace(/\s+/g, ' ').trim();
          const t = n(document.body.innerText);
          return /(没有满意的推荐结果|推荐使用以下分类)/.test(t) ? null : true;
        })
        .catch(() => true),
    { timeoutMs: 12000, intervalMs: 500, label: 'reco-panel-gone' },
  ).catch(() => null);

  // ★ FIX(2026-12-04)：优先 DOM click 点「下一步」，坐标点击在按钮被遮挡/在视口外时会静默失败
  const _clickNext = async () => {
    const dom = await page
      .evaluate(() => {
        const vis = (e) => !!(e && e.offsetParent);
        const n = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
        const b = [...document.querySelectorAll('button')].filter((x) => vis(x) && /^下一步/.test(n(x))).pop();
        if (!b) return false;
        b.scrollIntoView({ block: 'center' });
        b.click();
        return true;
      })
      .catch(() => false);
    if (dom) return { ok: true, how: 'dom_click' };
    return clickText(page, '下一步', { exact: false, timeoutMs });
  };
  // ★ 4.2（跨类目报告 2026-12-04）：食品等特殊类目需「承诺函 + 资质」，
  //   「下一步」是 disabled 的，盲目重试只会拿到空 profile → 直接识别并返回 needs_qualification
  {
    const _qual = await page
      .evaluate(() => {
        const n = (e) => (e && (e.innerText || e.textContent) ? String(e.innerText || e.textContent).replace(/\s+/g, ' ').trim() : '');
        const vis = (e) => !!(e && e.offsetParent);
        const body = n(document.body);
        const nextBtn = [...document.querySelectorAll('button')].filter((b) => vis(b) && /^\u4e0b\u4e00\u6b65/.test(n(b))).pop();
        const disabled = !!(nextBtn && (nextBtn.disabled || /disabled/i.test(String(nextBtn.className || ''))));
        const needsQual = /(\u8d44\u8d28|\u8bb8\u53ef\u8bc1|\u627f\u8bfa\u51fd|\u5907\u6848\u51ed\u8bc1|\u5c0f\u4f5c\u574a)/.test(body);
        // ★ 收紧条件：必须「有资质字样」**且**（下一步 disabled 或 出现承诺函勾选）
        //   （服装等普通类目页面也有「商品资质」字样，只看字样会误报）
        const _agree = /\u6211\u5df2\u9605\u8bfb\u5e76\u540c\u610f/.test(body);
        if (!(needsQual && (disabled || _agree))) return null;
        const m = body.match(/(\u98df\u54c1\u751f\u4ea7\u8bb8\u53ef\u8bc1|\u98df\u54c1\u7ecf\u8425\u8bb8\u53ef\u8bc1|\u4ec5\u9500\u552e\u9884\u5305\u88c5\u98df\u54c1\u5907\u6848\u51ed\u8bc1|\u5c0f\u4f5c\u574a\u8bb8\u53ef\u8bc1|\u98df\u54c1\u7ecf\u8425\u627f\u8bfa\u51fd)/g);
        return { disabled, quals: m ? [...new Set(m)] : [], needAgree: /\u6211\u5df2\u9605\u8bfb\u5e76\u540c\u610f/.test(body) };
      })
      .catch(() => null);
    if (_qual) {
      return {
        ok: false,
        reason: 'needs_qualification',
        qualification: _qual.quals,
        nextDisabled: _qual.disabled,
        needAgree: _qual.needAgree,
        note: '该类目需先上传资质并勾选承诺函（合规承诺不应自动勾选，交人工处理）',
      };
    }
  }

  let clicked = await _clickNext();
  const deadline = Date.now() + 45000;
  let _retry = 0;
  let last = null;
  while (Date.now() < deadline) {
    const ready = await page.evaluate(() => {
      const norm = (x) => (x || "").replace(/\s+/g, " ").trim();
      const t = (document.body.innerText || "").replace(/\s+/g, " ");
      let categoryRaw = null;
      const i = t.indexOf("商品分类");
      if (i >= 0) {
        const tail = t.slice(i + 4);
        const j = tail.indexOf("修改分类");
        categoryRaw = norm(j > 0 && j < 120 ? tail.slice(0, j) : tail.slice(0, 80));
      }
      const m = t.match(/商品分类\s*([\u4e00-\u9fa5A-Za-z0-9/]+(?:\s*>\s*[\u4e00-\u9fa5A-Za-z0-9/]+)+)/);
      return {
        onForm: location.href.includes("goods_add"),
        hasBrand: t.includes("品牌"),
        hasCarousel: t.includes("商品轮播图"),
        hasModify: t.includes("修改分类"),
        category: m ? m[1] : categoryRaw,
        categoryRaw,
      };
    });
    last = ready;
    if (ready.onForm && ready.hasCarousel && ready.hasModify) return { ok: true, clicked, ...ready };
    // ★ B15：没进去且还停在推荐/类目页 → 每 4 秒重试点一次「下一步」（最多 3 次）
    if (!ready.hasCarousel && _retry < 3 && Date.now() > deadline - 45000 + (_retry + 1) * 4000) {
      _retry++;
      // ★★ 报告 2026-12-10（问题 B）：**重试前先看面板还在不在**
      //   实测：点完卡面板可能被重新渲染（卡没选上），此时再点「下一步」也没用。
      const _panelStill = await page
        .evaluate(() => {
          const t = (document.body.innerText || '').replace(/\s+/g, ' ');
          return /(推荐使用以下分类|更符合平台规则)/.test(t);
        })
        .catch(() => false);
      if (_panelStill) {
        console.log('[上架] ② 推荐面板仍在 → 重新点选分类卡（第', _retry, '次）');
        await _pickReco().catch(() => {});
        await sleep(1200);
      }
      console.log('[上架] ② 尚未进表单 → 重试点「下一步」第', _retry, '次');
      clicked = (await _clickNext().catch(() => clicked)) || clicked;
      // ★ 9.1（跨类目增补 2026-12-04）：连续点击无进展 + 页面有生鲜/食品/资质字样
      //   → 判为前置条件拦截（水果生鲜就是这种：无承诺函弹窗、按钮也不 disabled，但就是进不去）
      if (_retry >= 2) {
        const _blocked = await page
          .evaluate(() => {
            const t = (document.body.innerText || '').replace(/\s+/g, ' ');
            const hits = [];
            // ★★ 收紧（2026-12-05）：只认**明确的资质门禁文案**，不能靠单个词
            //   （实测毛巾页也有「资质」字样 → 误判 needs_qualification）
            const PATTERNS = [
              /需要审核任意一项资质/,
              /\u98df\u54c1\u7ecf\u8425\u627f\u8bfa\u51fd/,
              /\u98df\u54c1\u751f\u4ea7\u8bb8\u53ef\u8bc1/,
              /\u98df\u54c1\u7ecf\u8425\u8bb8\u53ef\u8bc1/,
              /\u4ec5\u9500\u552e\u9884\u5305\u88c5\u98df\u54c1\u5907\u6848\u51ed\u8bc1/,
              /\u5c0f\u4f5c\u574a\u8bb8\u53ef\u8bc1/,
              /\u751f\u9c9c\u7c7b\u76ee.{0,10}\u9650\u5236/,
              /\u672a\u6ee1\u8db3.{0,10}\u524d\u7f6e\u6761\u4ef6/,
            ];
            for (const re of PATTERNS) {
              const mm = String(t || '').match(re);
              if (mm) hits.push(String(mm[0]).slice(0, 20));
            }
            return hits;
          })
          .catch(() => []);
        if (_blocked && _blocked.length) {
          return {
            ok: false,
            reason: 'needs_qualification',
            qualification: [],
            blockedBy: _blocked,
            nextDisabled: false,
            note: '该类目可能需先满足前置条件（资质/生鲜类目限制），「下一步」无法推进；请人工确认',
          };
        }
      }
    }
    await sleep(500);
  }
  // ★★ 报告 2026-12-10（问题 B）：失败时给**可用的原因**
  //   原来只返回 {ok:false} → 上层只能报 not_on_form，看不出是「卡没点上」还是「下一步被挡」
  const _finalPanel = await page
    .evaluate(() => {
      const t = (document.body.innerText || '').replace(/\s+/g, ' ').trim();
      const hasReco = /(推荐使用以下分类|更符合平台规则)/.test(t);
      return { hasReco, sample: t.slice(0, 200) };
    })
    .catch(() => ({ hasReco: false, sample: '' }));
  return {
    ok: false,
    clicked,
    ...(last || {}),
    reason: _finalPanel.hasReco ? 'reco_panel_stuck' : 'next_button_no_effect',
    panelText: _finalPanel.hasReco ? _finalPanel.sample : null,
    note: _finalPanel.hasReco
      ? '点完分类卡后面板仍在，「下一步」3 次无效；建议换新 tab 重跑（工具层 retryOnFail 会自动处理）'
      : '点了「下一步」但页面没朝 goods_add 走；可能是按钮被遮挡或前置条件未满足',
  };
}

/** 等类目推荐卡 / 手动入口 / 「查看更多推荐」出现（有的店铺要等主图处理完才渲染推荐卡） */
export async function waitCategoryPickerReady(page, { timeoutMs = 60000, intervalMs = 400 } = {}) {
  const wait = await waitUntil(
    () => page.evaluate(() => {
      const vis = (e) => !!(e && e.offsetParent);
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const hasCards = document.querySelectorAll('[class*="cateItemCard"], [class*="chooseCategory"]').length > 0;
      const hasMore = [...document.querySelectorAll("*")].some((e) => vis(e) && /查看更多推荐/.test(e.innerText || ""));
      const hasManual = [...document.querySelectorAll("button")].some((e) => vis(e) && norm(e.innerText).startsWith("手动选择"));
      return hasCards || hasMore || hasManual ? { hasCards, hasMore, hasManual } : null;
    }),
    { timeoutMs, intervalMs, label: "category-picker-ready" },
  );
  return { ok: !!wait.value, waitedMs: wait.waitedMs, ...(wait.value || {}) };
}

/** 主图上传（新版页：第一个可见 file input；旧版页：逐个图片 input 试 + 主图计数验证）
 *
 * `fireAndGo: true` 时只负责把文件按顺序发出去（每张仅等一个很短的受理窗口），
 * 立刻返回，让调用方先去填标题/选类目；完成度由 `waitMainUploads` 在真正需要时再等。
 */
export async function uploadMainImages(page, files, { capacity = 10, timeoutMs = 180000, fireAndGo = false } = {}) {
  const n = Math.min(files.length, capacity);
  const marker = "ego-main-" + Date.now();
  const sel = await page.evaluate((mkv) => {
    const el = [...document.querySelectorAll("input[type=file]")].find((i) => i.offsetParent) || document.querySelector("input[type=file]");
    if (!el) return null;
    el.setAttribute("data-ego", mkv);
    return 'css:input[data-ego="' + mkv + '"]';
  }, marker);

  if (sel) {
    // 主图两个模式：
    //  - 默认：逐张上传并逐张确认（顺序最稳，但每张要等平台处理完）
    //  - fireAndGo：先试**一次 setInputFiles 传整组**（与 pdd-product-listing 同做法）；
    //    但必须先看到计数真的增长才算下发成功，否则回退逐张 —— 吞掉错误会造成"报告已下发、其实一张没传"。
    const want = files.slice(0, n);
    if (fireAndGo) {
      const counterUp = async () => {
        const c = await readImageCounters(page).catch(() => []);
        return (c.find((x) => x.total === capacity) || c[0] || {}).up || 0;
      };
      let batchAccepted = false;
      let batchError = null;
      try {
        await page.setInputFiles(sel, want);
        const grew = await waitUntil(async () => {
          const up = await counterUp();
          return up > 0 ? up : null;
        }, { timeoutMs: 6000, intervalMs: 300, label: "main-batch-accepted" });
        batchAccepted = !!grew.value;
      } catch (e) {
        batchError = String(e && e.message || e).slice(0, 200);
        log("② 主图整组下发失败，回退逐张：", batchError);
      }
      if (batchAccepted) return { ok: true, how: "batch_once", fired: want.length };
      log("② 主图整组下发未被接受（计数仍为 0），回退逐张上传");
    }
    for (const f of want) {
      const before = await readImageCounters(page)
        .then((c) => ((c.find((x) => x.total === capacity) || c[0] || {}).up || 0))
        .catch(() => 0);
      await page.setInputFiles(sel, [f]).catch(() => {});
      const dl = Date.now() + 30000;
      let grew = false;
      while (Date.now() < dl) {
        await sleep(350);
        const c = await readImageCounters(page).catch(() => []);
        const nowUp = (c.find((x) => x.total === capacity) || c[0] || {}).up || 0;
        const thumbs = await page
          .evaluate(() => [...document.querySelectorAll("img")].filter((i) => i.offsetParent && /pddpic|pfs\.pinduoduo/.test(i.src || "")).length)
          .catch(() => 0);
        if (nowUp > before || thumbs > before) {
          grew = true;
          break;
        }
      }
      if (!grew) {
        await page.setInputFiles(sel, [f]).catch(() => {});
        await waitUntil(async () => {
          const c = await readImageCounters(page).catch(() => []);
          const nowUp = (c.find((x) => x.total === capacity) || c[0] || {}).up || 0;
          return nowUp > before ? nowUp : null;
        }, { timeoutMs: 20000, intervalMs: 250, label: "main-retry" });
      }
    }
    if (fireAndGo) return { ok: true, how: "fire_and_go", fired: want.length };
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      await sleep(400);
      const thumb = await page.evaluate(() => {
        const norm = (x) => (x || "").replace(/\s+/g, " ").trim();
        const imgs = [...document.querySelectorAll("img")].filter((i) => i.offsetParent && /pddpic|pfs\\.pinduoduo/.test(i.src || "")).length;
        const swaps = [...document.querySelectorAll("*")].filter((e) => e.offsetParent && !e.children.length && norm(e.textContent) === "更换").length;
        return Math.max(imgs, swaps);
      }).catch(() => 0);
      const c = await readImageCounters(page);
      last = c.find((x) => x.total === capacity) || c[0] || null;
      if (thumb >= n || (last && last.up >= n)) return { ok: true, thumbs: thumb, uploaded: last ? last.up : thumb };
    }
    if (last && last.up > 0) return { ok: true, thumbs: last.up, uploaded: last.up };
  }

  // 旧版页兜底：逐个图片 input 试（一次只能传 1 张，靠计数验证）
  const imgIdx = await page.evaluate(() =>
    [...document.querySelectorAll("input[type=file]")].map((f, i) => ({ i, accept: f.accept || "" })).filter((x) => /image/i.test(x.accept)).map((x) => x.i)
  );
  for (const idx of imgIdx) {
    const mk2 = "ego-mainx-" + Date.now() + "-" + idx;
    const s2 = await page.evaluate(({ i, mm }) => {
      const f = document.querySelectorAll("input[type=file]")[i];
      if (!f) return null;
      f.setAttribute("data-ego", mm);
      return 'css:input[data-ego="' + mm + '"]';
    }, { i: idx, mm: mk2 }).catch(() => null);
    if (!s2) continue;
    for (const f of files.slice(0, n)) {
      const before = (await mainImagesState(page).catch(() => null) || {}).uploaded || 0;
      if (before >= n) break;
      await page.setInputFiles(s2, [f]).catch(() => {});
      const dl = Date.now() + 30000;
      while (Date.now() < dl) {
        await sleep(1200);
        const st = await mainImagesState(page).catch(() => null);
        if (st && st.uploaded > before) break;
      }
    }
    const st2 = await mainImagesState(page).catch(() => null);
    if (st2 && st2.uploaded >= n) return { ok: true, how: "old_page_index_" + idx, uploaded: st2.uploaded, total: st2.total };
  }
  // ★ 用户口径：主图失败**直接整批重来，不做删除**（详情图例外，才需要删那一张重传）
  {
    const want = files.slice(0, n);
    log("② 主图未齐 → 整批重传一次（不删除任何已传图）");
    await page.setInputFiles(sel, want).catch(() => {});
    await waitUntil(
      async () => {
        const c = await readImageCounters(page).catch(() => []);
        const up = (c.find((x) => x.total === capacity) || c[0] || {}).up || 0;
        return up >= n ? up : null;
      },
      { timeoutMs: 90000, intervalMs: 600, label: "main-batch-retry" },
    ).catch(() => {});
    const c2 = await readImageCounters(page).catch(() => []);
    const up2 = (c2.find((x) => x.total === capacity) || c2[0] || {}).up || 0;
    if (up2 >= n) return { ok: true, how: "batch_retry_no_delete", uploaded: up2, want: n };
  }

  return { ok: false, reason: "main_upload_failed", state: await mainImagesState(page).catch(() => null) };
}

/** 等主图上传真正完成（配合 uploadMainImages 的 fireAndGo：先发出去，需要时再等） */
export async function waitMainUploads(page, expect, { timeoutMs = 120000, intervalMs = 300 } = {}) {
  const wait = await waitUntil(async () => {
    const counters = await readImageCounters(page).catch(() => []);
    const up = (counters.find((x) => x.total === expect) || counters[0] || {}).up || 0;
    const thumbs = await page
      .evaluate(() => [...document.querySelectorAll("img")].filter((i) => i.offsetParent && /pddpic|pfs\.pinduoduo/.test(i.src || "")).length)
      .catch(() => 0);
    return up >= expect || thumbs >= expect ? { up, thumbs } : null;
  }, { timeoutMs, intervalMs, label: "main-uploads" });
  return { ok: !!wait.value, waitedMs: wait.waitedMs, ...(wait.value || {}) };
}

/** 填标题（聚焦 → 输入 → 失焦，读回校验） */
export async function fillTitle(page, title) {
  const sel = 'input[placeholder*="商品标题"]';
  const want = String(title);
  const readTitle = () => page.evaluate(() => {
    const i = [...document.querySelectorAll("input")].find((x) => /商品标题/.test(x.placeholder || ""));
    const t = (document.body.innerText || "").replace(/\s+/g, "");
    const m = t.match(/\d+\/60/);
    return { value: i ? i.value : null, counter: m ? m[0] : null };
  });
  let last = { value: null, counter: null };
  // 2026-12-21 现场修复：标题框先出现、页面初始化后到 →
  //   刚填进去 30 字（57/60）约 1.5s 后被打回 0/60（实测）。
  //   原来只看一次 value（那时还在）→ 报 ok:true 但实际没留下。
  //   现在：填完等 2s 复核；没站住就重填（最多 3 次），并把计数器一起带回来。
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ok = await clickSelector(page, sel);
    if (!ok) return { ok: false, reason: "no_input" };
    await sleep(200);
    await page.keyboard.press("Control+a").catch(() => {});
    await page.keyboard.press("Backspace").catch(() => {});
    await page.keyboard.insertText(want);
    await page.evaluate(() => {
      const a = document.activeElement;
      if (a && typeof a.blur === "function") a.blur();
    });
    await sleep(600);
    last = await readTitle().catch(() => ({ value: null, counter: null }));
    if (last.value === want) {
      await sleep(2000);
      const again = await readTitle().catch(() => ({ value: null, counter: null }));
      last = again;
      if (again.value === want) return { ok: true, value: again.value, counter: again.counter, attempts: attempt };
    }
    await sleep(1200);
  }
  return { ok: false, reason: "title_not_sticky", value: last && last.value, counter: last && last.counter };
}

/** 图区上传（逐张 + 逐张核对计数） */
export async function uploadZoneFast(page, zoneName, capacity, files, { timeoutMs = 300000, waitMs = 60000, detailMode = "batch" } = {}) {
  const marker = "ego-zone-" + Date.now();
  const sel = await page.evaluate(
    ({ zone, mkv }) => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const vis = (e) => !!(e && e.offsetParent);
      const isVideoZone = /商品视频|商详视频|讲解视频/.test(zone);
      const blocks = [...document.querySelectorAll("div, section")].filter((e) => {
        if (!vis(e)) return false;
        const t = norm(e.textContent);
        if (!t.includes(zone) || t.length >= 9000) return false;
        if (!/已上传\s*\d+\s*\/\s*\d+|上传图片\s*\(\s*\d+\s*\/\s*\d+\s*\)/.test(t)) return false;
        const ins = [...e.querySelectorAll("input[type=file]")];
        return ins.some((f) => (isVideoZone ? /video/i : /image/i).test(f.accept || ""));
      });
      const block = blocks.sort((a, b) => norm(a.textContent).length - norm(b.textContent).length)[0];
      if (!block) return null;
      const isV = isVideoZone;
      const f = [...block.querySelectorAll('input[type=file]')].find((x) => (isV ? /video/i : /image/i).test(x.accept || "")) || block.querySelector('input[type=file]');
      if (!f) return null;
      f.setAttribute("data-ego", mkv);
      return 'css:input[data-ego="' + mkv + '"]';
    },
    { zone: zoneName, mkv: marker }
  );
  if (!sel) return { ok: false, reason: "zone_not_found", zone: zoneName };

  const isDetail = /商品详情/.test(zoneName);
  const readCount = async () => {
    if (isDetail) {
      const z = await readDetailZone(page).catch(() => null);
      return z && z.counter !== null ? z.counter : null;
    }
    const viaRegex = await page.evaluate((zone) => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const t = norm(document.body.innerText);
      const re = new RegExp(zone + "[\\s\\S]{0,220}?已上传\\s*(\\d+)\\s*/\\s*\\d+");
      const m = t.match(re);
      return m ? Number(m[1]) : null;
    }, zoneName).catch(() => null);
    if (viaRegex !== null) return viaRegex;
    if (/轮播图|主图/.test(zoneName)) {
      const st = await mainImagesState(page).catch(() => null);
      return st ? st.uploaded : null;
    }
    return null;
  };

  const want = Math.min(files.length, capacity);
  const skipped = [];
  const list = files.slice(0, want);

  // ── 详情区：逐张严格上传（计数器会把失败占位也算进 N/50，所以必须核对真实 pfs 图）──
  if (isDetail && detailMode !== "batch") {
    const failedImgs = [];
    let okCount = 0;
    let retries = 0;
    const orderLog = [];   // {file, pos} —— 用于核对「文件→格子」是否错位
    // 读「第 i 格」的状态：has_img（真图）/ no_img（占位）/ no_cell（还没这格）
    const cellState = (i) =>
      page
        .evaluate((idx) => {
          const vis = (e) => !!(e && e.offsetParent);
          const cs = [...document.querySelectorAll("[class*=ImageWithRemark_v2_imageContainer]")].filter(vis);
          const n = cs[idx];
          if (!n) return "no_cell";
          const im = n.querySelector("img");
          return im && /pfs\.pinduoduo\.com/i.test(im.getAttribute("src") || "") ? "has_img" : "no_img";
        }, i)
        .catch(() => "no_cell");

    for (const f of list) {
      let done = false;
      for (let att = 1; att <= 6 && !done; att++) {
        const z0 = await readDetailZone(page).catch(() => null);
        const baseCnt = z0 ? z0.containers || 0 : 0;
        await page.setInputFiles(sel, [f]).catch(() => {});

        // ① 等待：只认 baseCnt 这一格出现真图（不看「最后一个格子」，那会读到上一张的图）
        const deadline = Date.now() + 40000;
        let okNow = false;
        while (Date.now() < deadline) {
          await sleep(350);
          const z = await readDetailZone(page).catch(() => null);
          if (!z || (z.containers || 0) <= baseCnt) continue;
          if ((await cellState(baseCnt)) === "has_img") {
            okNow = true;
            break;
          }
        }

        if (okNow) {
          done = true;
          okCount += 1;
          orderLog.push({ file: String(f).split("/").pop(), pos: baseCnt + 1 });
        } else {
          retries += 1;
          // ② 失败处理：那一格有占位就删掉它再重传；连格子都没有就什么都不删
          const st2 = await cellState(baseCnt);
          if (st2 === "no_img") {
            // 删「本次这一格」并**确认删净**（容器数回到 baseCnt）；删不净就停，绝不继续传下一张造成累积
            let settled = false;
            for (let dk = 0; dk < 3 && !settled; dk++) {
              await deleteDetailAt(page, baseCnt).catch(() => null);
              await sleep(900);
              const z3 = await readDetailZone(page).catch(() => null);
              if ((z3 && (z3.containers || 0)) <= baseCnt) settled = true;
            }
            if (!settled) {
              throw new Error("detail_delete_failed: 第 " + (baseCnt + 1) + " 格占位删不掉（容器数没降下来）");
            }
          }
          // 再兜一层：容器数不能超过「已成功数 + 本次这一格」
          const zNow = await readDetailZone(page).catch(() => null);
          if (zNow && (zNow.containers || 0) > baseCnt + 1) {
            throw new Error(
              "detail_container_overflow: 容器 " + zNow.containers + " > 预期 " + (baseCnt + 1) + "（第 " + (baseCnt + 1) + " 格）",
            );
          }
          await sleep(600);
        }
      }
      if (!done) {
        // ★ 一张不落地就**绝不往下传**：否则下一张会顶掉这一格的占位，导致「12 被 13 覆盖」
        failedImgs.push(String(f).split("/").pop());
        throw new Error(
          "detail_upload_failed:" + String(f).split("/").pop() + "（该张 6 次重试仍无真图，已停止整批上传）",
        );
      }
    }
    const fin = await readDetailZone(page).catch(() => null);
    return {
      ok: failedImgs.length === 0 && okCount === want && (fin ? fin.realImgs || 0 : 0) === want,
      uploaded: fin ? fin.containers : null,
      want,
      okCount,
      failedImgs,
      failedCount: failedImgs.length,
      retries,
      realImgs: fin ? fin.realImgs : null,
      containers: fin ? fin.containers : null,
      zone: zoneName,
      how: "detail_strict",
      orderLog,
    };
  }

  // ── 详情区：批量上传（detailMode="batch"）；快，但失败不会自动重传，只用 realImgs 兜底判定 ──
  if (isDetail && detailMode === "batch") {
    await page.setInputFiles(sel, list).catch(() => {});
    // ★ 判据：容器数到齐 **且真图数到齐**（只等容器数会在图片转码期间误报 realImgs=0）
    await waitUntil(
      async () => {
        const z = await readDetailZone(page).catch(() => null);
        if (!z || (z.containers || 0) < want) return null;
        if ((z.realImgs || 0) < want) return null;
        return z;
      },
      { timeoutMs: Math.round(timeoutMs * 0.6), intervalMs: 600, label: "detail-batch" },
    ).catch(() => null);
    await sleep(1500);
    const fin = await readDetailZone(page).catch(() => null);
    const real = fin ? fin.realImgs || 0 : 0;
    return {
      ok: real >= want && (fin ? (fin.failed || 0) === 0 : false),
      uploaded: fin ? fin.containers : null,
      want,
      okCount: real,
      failedImgs: [],
      failedCount: Math.max(0, want - real),
      retries: 0,
      realImgs: fin ? fin.realImgs : null,
      containers: fin ? fin.containers : null,
      zone: zoneName,
      how: "detail_batch",
    };
  }

  let up = (await readCount()) ?? 0;
  for (const f of list) {
    if ((up ?? 0) >= want) break;
    const before = up ?? 0;
    await page.setInputFiles(sel, [f]).catch(() => {});
    const deadline = Date.now() + 30000;
    let grew = false;
    while (Date.now() < deadline) {
      await sleep(800);
      const now = await readCount();
      if (now !== null && now > before) { up = now; grew = true; break; }
      if (now !== null) up = now;
    }
    if (!grew) skipped.push(String(f).split("/").pop());
  }
  let final = await readCount();

  // 兜底：隐藏 input 塞不进去时，点区块内「本地上传」走 filechooser（也逐张）
  if ((final ?? 0) < want) {
    const upBtn = await page.evaluate((zone) => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const vis = (e) => !!(e && e.offsetParent);
      const blocks = [...document.querySelectorAll("div, section")].filter((e) => {
        if (!vis(e)) return false;
        const t = norm(e.textContent);
        if (!t.includes(zone) || t.length >= 9000) return false;
        if (!/已上传\s*\d+\s*\/\s*\d+|上传图片\s*\(\s*\d+/.test(t)) return false;
        return [...e.querySelectorAll('input[type=file]')].some((f2) => /image/i.test(f2.accept || ""));
      });
      const block = blocks.sort((a, b) => norm(a.textContent).length - norm(b.textContent).length)[0];
      if (!block) return null;
      const hits = [...block.querySelectorAll("*")].filter((e) => vis(e) && !e.children.length && norm(e.textContent) === "本地上传");
      if (!hits.length) return null;
      const el = hits[hits.length - 1];
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }, zoneName).catch(() => null);

    if (upBtn) {
      for (const f of list) {
        if ((final ?? 0) >= want) break;
        try {
          const cp = page.waitForFileChooser({ timeout: 9000 });
          await page.mouse.click(upBtn.x, upBtn.y, { label: "zone local upload" });
          const ch = await cp;
          await ch.setFiles([f]);
        } catch (e) {
          break;
        }
        const dl = Date.now() + 25000;
        while (Date.now() < dl) {
          await sleep(1500);
          final = await readCount();
          if ((final ?? 0) >= want) break;
        }
      }
      if ((final ?? 0) >= want) return { ok: true, how: "zone_local_upload_button", uploaded: final, want, skipped: [], zone: zoneName };
    }
  }

  // 详情区：计数器会把「上传失败」的占位也算进 N/50，这里单独核对并把失败项映射回文件名
  let failedImgs = [];
  if (isDetail) {
    const z = await readDetailZone(page).catch(() => null);
    if (z && (z.failed || 0) > 0) {
      failedImgs = (z.failedIdx || []).map((i) => String(list[i] || "").split("/").pop()).filter(Boolean);
    }
  }
  return {
    ok: final !== null && final >= want && failedImgs.length === 0,
    uploaded: final,
    want,
    skipped,
    failedImgs,
    failedCount: failedImgs.length,
    zone: zoneName,
  };
}

/**
 * 删除详情区第 index 张（0-based）。用于「上传失败占位」的原地清理。
 * hover 后容器内会出现 DeleteIcon_v2_delete，点它即可删除。
 */
export async function deleteDetailAt(page, index) {
  const pos = await page.evaluate((i) => {
    const vis = (e) => !!(e && e.offsetParent);
    const cs = [...document.querySelectorAll("[class*=ImageWithRemark_v2_imageContainer]")].filter(vis);
    const n = cs[i];
    if (!n) return null;
    n.scrollIntoView({ block: "center" });
    const r = n.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), total: cs.length };
  }, index);
  if (!pos) return { ok: false, reason: "container_not_found", index };
  await page.mouse.move(pos.x, pos.y);
  await sleep(900);
  const del = await page.evaluate((i) => {
    const vis = (e) => !!(e && e.offsetParent);
    const cs = [...document.querySelectorAll("[class*=ImageWithRemark_v2_imageContainer]")].filter(vis);
    const n = cs[i];
    if (!n) return null;
    const ico =
      [...n.querySelectorAll("i, span, div, svg")].filter(vis).find((e) => /DeleteIcon|delete/i.test(String(e.className || "") + (e.getAttribute("data-testid") || ""))) || null;
    if (!ico) return null;
    const r = ico.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), cls: String(ico.className).slice(0, 40) };
  }, index);
  if (!del) return { ok: false, reason: "delete_icon_not_found", index };
  await page.mouse.click(del.x, del.y, { label: "delete detail" });
  await sleep(1600);
  const after = await readDetailZone(page).catch(() => null);
  return { ok: !!after && (after.containers || 0) < (pos.total || 0), index, before: pos.total, after: after ? after.containers : null, icon: del.cls };
}

/** 详情区读数（计数 + 缩略图容器） */
export async function readDetailZone(page) {
  return page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const vis = (e) => !!(e && e.offsetParent);
    const t = norm(document.body.innerText);
    const m = t.match(/已上传\s*(\d+)\s*\/\s*50/);
    const counter = m ? Number(m[1]) : null;
    const containers = [...document.querySelectorAll('[class*=ImageWithRemark_v2_imageContainer]')].filter(vis);
    const srcs = containers.map((n) => {
      const im = n.querySelector("img");
      return im ? im.getAttribute("src") || "" : "";
    }).filter(Boolean);
    // 「上传失败」占位也算容器，计数器也会把它算进 N/50 —— 必须单独检测
    const failedIdx = [];
    containers.forEach((n, i) => {
      if (/上传失败|重试/.test(norm(n.innerText))) failedIdx.push(i);
    });
    const noImgIdx = [];
    containers.forEach((n, i) => {
      const im = n.querySelector("img");
      if (!im || !(im.getAttribute("src") || "")) noImgIdx.push(i);
    });
    const realImgs = containers.filter((n) => {
      const im = n.querySelector("img");
      return !!(im && /pfs\.pinduoduo\.com/i.test(im.getAttribute("src") || ""));
    }).length;
    return {
      counter,
      containers: containers.length,
      imgs: [...new Set(srcs)],
      failed: failedIdx.length,
      failedIdx,
      noImg: noImgIdx.length,
      noImgIdx,
      realImgs,
    };
  });
}

/** 品牌输入（点开下拉 → 找现成选项 → 找不到才打字过滤 → 读回） */
export async function fillBrand(page, brand) {
  const has = await clickSelector(page, 'input[placeholder*="品牌名称"]');
  if (!has) return { ok: false, reason: "no_brand_input" };
  const findOption = (b) => page.evaluate((want) => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    // 先精确匹配，再退一步取「包含该品牌名」的短选项（有的店铺品牌写作「祺讯(授权)」）
    let els = [...document.querySelectorAll("*")].filter((el) => el.offsetParent && norm(el.textContent) === want);
    if (!els.length) {
      els = [...document.querySelectorAll("*")].filter((el) => {
        if (!el.offsetParent) return false;
        const txt = norm(el.textContent);
        return txt.length <= want.length + 12 && txt.includes(want) && !/立即体验|换背景/.test(txt);
      });
    }
    if (!els.length) return null;
    const el = els[els.length - 1];
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, String(brand));

  // 先点开下拉看现成选项（实测有的店铺品牌列表直接展开，输入反而把候选过滤没了）
  let pos = (await waitUntil(() => findOption(brand), { timeoutMs: 3500, intervalMs: 200, label: "brand-open" })).value;
  if (!pos) {
    await page.keyboard.insertText(String(brand));
    pos = (await waitUntil(() => findOption(brand), { timeoutMs: 6000, intervalMs: 250, label: "brand-typed" })).value;
  }
  if (pos) await page.mouse.click(pos.x, pos.y, { label: "choose brand" });
  // ★ B24：平台选「无品牌」后落地为「无品牌/无注册商标」→ 回读判定要归一化
  //   （与 validateForm 的 _brandNorm 一致；否则日志会报“重设失败”但 ⑩ 实际通过）
  const _bn = (x) => String(x || "").split("/")[0].replace(/\s+/g, "").trim();
  const readbackWait = await waitUntil(
    () => page.evaluate((b) => {
      const want = String(b || "").split("/")[0].replace(/\s+/g, "").trim();
      const i = [...document.querySelectorAll("input")].find((x) => /品牌名称/.test(x.placeholder || ""));
      if (!i) return null;
      const got = String(i.value || "").split("/")[0].replace(/\s+/g, "").trim();
      return got && got === want ? i.value : null;
    }, String(brand)),
    { timeoutMs: 6000, intervalMs: 250, label: "brand-readback" },
  );
  const back = readbackWait.value
    || await page.evaluate(() => {
      const i = [...document.querySelectorAll("input")].find((x) => /品牌名称/.test(x.placeholder || ""));
      return i ? i.value : null;
    });
  // ★ B24：ok 判定也归一化（无品牌 ≡ 无品牌/无注册商标）
  return { ok: _bn(back) === _bn(brand), value: back };
}

/** 读某属性当前值（form-item → input / chip 文本） */
export async function readAttr(page, label) {
  return page.evaluate((lab) => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const nodes = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter((e) => e.offsetParent);
    for (const n of nodes) {
      const l = norm(n.querySelector("label")?.innerText || "").replace(/^重要\s*/, "");
      if (l !== lab) continue;
      // ★★ P0-3（问题报告 2026-12-08）：**可见的已选文案优先，不能先信 input.value**
      //   原写法 `return (inp && inp.value) || sv || ""` 会假成功：
      //   受控组件被 React 重置后，input.value 仍可能是写入值，
      //   但页面渲染出来的「已选文案」是空的→ 日志说 ok:true、页面还是「请选择」
      //   实测：中层厚度 = {"value":"2.00","got":"2.00","ok":true} 但 ⑩ validateForm 报 attr_中层厚度: (空)
      //
      //   1) 优先：已选文案（selectValue / tag / 选中项）
      // ★ 多个嵌套元素（tag 在 tag 里）会把同一文案拼多遍：实测 "got":"复膜 复膜 复膜 复膜"
      //   → **按文案去重**（多选场景如 "客厅 客厅 卧室" 也能正确得到 "客厅 客厅 卧室"→去重后 "客厅 卧室"）
      const _uniq = (xs) => {
        const seen = new Set();
        const out = [];
        for (const x of xs) {
          const v = String(x || "").replace(/\s+/g, " ").trim();
          if (!v || seen.has(v)) continue;
          seen.add(v);
          out.push(v);
        }
        return out;
      };
      const _raw = _uniq(
        [...n.querySelectorAll('[class*="selectValue"], [class*="tag"], [class*="Tag"], [class*="selected"]')].map(
          (e) => e.innerText,
        ),
      );
      // ★★ 多选时外层容器也会命中：实测 ["防水 耐磨 防撞", "防水", "耐磨", "防撞"]
      //   → 会拼成 "防水 耐磨 防撞 防水 耐磨 防撞"。
      //   去掉「被其他项包含」的长串（保留叶子 tag）。
      const _leaf = _raw.filter((x) => !_raw.some((y) => y !== x && y.includes(x)));
      const sv = (_leaf.length ? _leaf : _raw).join(" ");
      if (sv) return sv;
      //   2) 其次：input.value（但排除 placeholder 占位、只读空值）
      const inp = n.querySelector("input");
      if (inp) {
        const iv = String(inp.value || "").trim();
        const ph = String(inp.placeholder || "").trim();
        if (iv && iv !== ph && iv !== "请选择" && iv !== "请输入") return iv;
      }
      //   3) 最后：整个 form-item 的可见文本（去掉 label）—— 仍是空/占位就返回 ""
      const labTxt = norm(n.querySelector("label")?.innerText || "");
      const full = norm(n.innerText || "");
      const rest = norm(full.replace(labTxt, ""));
      // ★ 同一文案会在多层容器里重复出现（实测 "got":"覆膜 覆膜 覆膜 覆膜"）
      //   → 去掉**连续重复**的词（不影响 includes 判断，但日志干净）
      const _dedup = (x) => {
        const parts = String(x || "").trim().split(/\s+/);
        const out = [];
        let prev = null;
        for (const p of parts) {
          if (p && p !== prev) {
            out.push(p);
            prev = p;
          }
        }
        return out.join(" ");
      };
      const rest2 = _dedup(rest);
      if (rest2 && rest2 !== "请选择" && rest2 !== "请输入" && rest2 !== "重要") return rest2;
      return "";
    }
    return null;
  }, label);
}

/** 属性批量填写（候选数组取第一个；必须真点中选项才算成功） */
/**
 * ★★ 出包报告4 2026-12-09（P0）：**多选属性只填了第一个值**
 *   实测：踢脚线「功能」包里写了 3 个值（防水/耐磨/防撞），页面只落了 1 个，
 *   而 validateForm 只比 arr[0] → allPass=true 完全掩盖了丢值（9/9 条全中）。
 *
 *   readSelectedTags：读该属性行里**已选的 tag 文案集合**
 *   ★ 必须先读再点：多选字段再点一次会把已选值**取消**掉（L1382 附近已有记录）
 */
export async function readSelectedTags(page, label) {
  return page
    .evaluate((lab) => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const cleanLab = (t) => norm(t).replace(/^[*＊]/, "").replace(/^重要\s*/, "").trim();
      const nodes = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter((e) => e.offsetParent);
      for (const n of nodes) {
        if (cleanLab(n.querySelector("label")?.innerText || "") !== lab) continue;
        const tags = [...n.querySelectorAll('[class*="tag"], [class*="Tag"], [class*="selectValue"], [class*="selected"]')]
          .filter((e) => e.offsetParent)
          .map((e) => norm(e.innerText || e.textContent))
          .filter((t) => t && t.length <= 40 && !/请选择|请输入|重要/.test(t));
        return [...new Set(tags)];
      }
      return null;
    }, label)
    .catch(() => null);
}

/**
 * 多选属性补齐：首个值已由主流程填好，这里把剩下的依次点完。
 *   返回 { want, filled: [...], missing: [...] }；missing 非空 → 上层应记 needReview
 */
export async function fillExtraMultiValues(page, label, values) {
  const want = (values || []).map((v) => String(v).trim()).filter(Boolean);
  if (want.length <= 1) return { want: want.length, filled: [], missing: [] };

  const out = { want: want.length, filled: [], missing: [], how: "multi" };
  let got = (await readSelectedTags(page, label)) || [];
  out.filled = [...got];

  for (const v of want) {
    // ★ 已选就跳过（再点会取消）
    if (got.includes(v)) continue;

    // 确保面板打开（已开就别再点 input，否则会关掉）
    const panelOpen = await page
      .evaluate(() => {
        return [...document.querySelectorAll("[class*=dropdownPanel], [class*=dropdownMain], [class*=PP_outerWrapper]")].some((e) => e.offsetParent);
      })
      .catch(() => false);
    if (!panelOpen) {
      const pos = await page
        .evaluate((lab) => {
          const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
          const cleanLab = (t) => norm(t).replace(/^[*＊]/, "").replace(/^重要\s*/, "").trim();
          const nodes = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter((e) => e.offsetParent);
          for (const n of nodes) {
            if (cleanLab(n.querySelector("label")?.innerText || "") !== lab) continue;
            const inp = n.querySelector("input");
            if (!inp || !inp.offsetParent) return null;
            inp.scrollIntoView({ block: "center" });
            const r = inp.getBoundingClientRect();
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          }
          return null;
        }, label)
        .catch(() => null);
      if (!pos) {
        out.missing.push(v);
        continue;
      }
      await page.mouse.click(pos.x, pos.y, { label: "multi open " + label }).catch(() => {});
      await sleep(800);
    }

    // 在当前浮层里找这个值（顺便先滚一下确保可见）
    const p = await page
      .evaluate((val) => {
        const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
        const panels = [...document.querySelectorAll("[class*=dropdownPanel], [class*=dropdownMain], [class*=PP_outerWrapper]")]
          .filter((e) => e.offsetParent && !/立即体验|换背景/.test(e.innerText || ""))
          .sort((a, b) => (a.innerText || "").length - (b.innerText || "").length);
        const scope = panels[0];
        if (!scope) return null;
        const els = [...scope.querySelectorAll("*")].filter((el) => el.offsetParent && norm(el.textContent) === norm(val));
        if (!els.length) return null;
        const el = els[els.length - 1];
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      }, v)
      .catch(() => null);

    if (!p) {
      out.missing.push(v);
      continue;
    }
    await page.mouse.click(p.x, p.y, { label: "multi pick " + v }).catch(() => {});
    await sleep(650);

    got = (await readSelectedTags(page, label)) || got;
    if (got.includes(v)) out.filled = [...got];
    else out.missing.push(v);
  }

  // 收尾：关掉面板
  await page.keyboard.press("Escape").catch(() => {});
  return out;
}

export async function applyAttributesByCandidates(page, attrs) {
  const results = [];
  const needReview = [];
  // ★★ P1-12（问题报告 2026-12-08）：页面根本没有这个属性行的，不算「没填完」
  //   实测：「商品名称」在墙贴类目不存在（validateForm 也说「跳过」），
  //   但每轮都进 needReview → 交付时容易误判成「没填完」
  const skippedNotOnPage = [];
  for (const [label, arr] of Object.entries(attrs || {})) {
    const value = String((arr && arr[0]) ?? "");
    if (!value) continue;
    let ok = false;
    let how = "datapack";
    let lastGot = null;
    let clicked = { ok: false };
    let notOnPage = false;   // ★ P1-12：页面没有这个属性行

    for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
      const pos = await page.evaluate((lab) => {
        const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
        const nodes = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter((e) => e.offsetParent);
        for (const n of nodes) {
          if (norm(n.querySelector("label")?.innerText || "").replace(/^重要\s*/, "") !== lab) continue;
          const inp = n.querySelector("input");
          if (!inp || !inp.offsetParent) return null;
          inp.scrollIntoView({ block: "center" });
          const r = inp.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        }
        return null;
      }, label);
      if (!pos) {
        notOnPage = true;   // ★ P1-12
        lastGot = null;
        break;
      }
      await page.mouse.click(pos.x, pos.y, { label: "open " + label });
      // 首次按原逻辑选；若失败（长列表类目如「适用场景」），第 2 次起先输入关键字过滤
      if (attempt > 1) {
        await sleep(500);
        await page.keyboard.insertText(String(value).slice(0, 4)).catch(() => {});
        await sleep(900);
      }
      // 等下拉真正出选项，而不是固定等 0.8s
      await waitUntil(
        () => page.evaluate((val) => {
          const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
          return [...document.querySelectorAll("*")].some(
            (el) => el.offsetParent && norm(el.textContent) === norm(val) && !/立即体验|换背景/.test(norm(el.textContent))
          );
        }, value),
        { timeoutMs: 4000, intervalMs: 200, label: "attr-options" },
      );
      await dismissOverlays(page);

      // 用真实鼠标点击选项（DOM .click() 对部分下拉不触发 React 选择，实测会出现"读回有值、字段仍空"）
      const optionPos = await page.evaluate((val) => {
        const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
        const els = [...document.querySelectorAll("*")].filter(
          (el) => el.offsetParent && norm(el.textContent) === norm(val) && !/立即体验|换背景/.test(norm(el.textContent))
        );
        if (!els.length) return null;
        const el = els[els.length - 1];
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      }, value).catch(() => null);
      clicked = optionPos ? { ok: true, how: "direct" } : { ok: false };
      if (optionPos) await page.mouse.click(optionPos.x, optionPos.y, { label: "pick " + label });
      if (clicked.ok) how = clicked.how;

      if (!clicked.ok) {
        // 只认「刚打开的那个下拉」：取可见面板里**文字最少**的那个（当前属性的选项列表通常很短），
        // 取最大的会点到别的、更早打开的下拉（实测会出现「普通商品/非二手」这类无关项）。
        // 真实鼠标点击（DOM .click() 对部分下拉不触发 React 选择）
        const clickExactInPanel = async (val) => {
          const p = await page.evaluate((v) => {
            const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
            const panels = [...document.querySelectorAll("[class*=dropdownPanel], [class*=dropdownMain], [class*=PP_outerWrapper]")]
              .filter((e) => e.offsetParent && !/立即体验|换背景/.test(e.innerText || ""))
              .sort((a, b) => (a.innerText || "").length - (b.innerText || "").length);
            const scope = panels[0];
            if (!scope) return null;
            const els = [...scope.querySelectorAll("*")].filter((el) => el.offsetParent && norm(el.textContent) === norm(v));
            if (!els.length) return null;
            const el = els[els.length - 1];
            el.scrollIntoView({ block: "center" });
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          }, val).catch(() => null);
          if (!p) return { ok: false };
          await page.mouse.click(p.x, p.y, { label: "pick attr option" });
          return { ok: true, how: "exact" };
        };
        const scrollPanel = () => page.evaluate(() => {
          const panels = [...document.querySelectorAll("[class*=dropdownPanel], [class*=dropdownMain], [class*=PP_outerWrapper]")]
            .filter((e) => e.offsetParent && !/立即体验|换背景/.test(e.innerText || ""))
            .sort((a, b) => (a.innerText || "").length - (b.innerText || "").length);
          const scope = panels[0];
          if (!scope) return false;
          const lists = [scope, ...scope.querySelectorAll("*")]
            .filter((e) => e.scrollHeight > e.clientHeight + 20 && e.clientHeight > 60);
          const list = lists.sort((a, b) => b.clientHeight - a.clientHeight)[0];
          if (!list) return false;
          list.scrollTop += Math.max(120, list.clientHeight - 40);
          return true;
        });

        // 第一步：**不打字**，直接在展开的下拉里滚动查找（全串搜索常被过滤成「搜索无结果」）
        for (let round = 0; round < 12 && !clicked.ok; round += 1) {
          clicked = await clickExactInPanel(value);
          if (clicked.ok) break;
          const moved = await scrollPanel();
          if (!moved) break;
          await sleep(220);
        }

        if (!clicked.ok) {
          // 第二步：退到短关键词（括号前那段）再滚动，覆盖虚拟列表很长的情况
          const keyword = String(value).split(/[（(【\[]/)[0].trim() || String(value);
          await page.keyboard.press("Control+a").catch(() => {});
          await page.keyboard.press("Backspace").catch(() => {});
          await page.keyboard.insertText(keyword).catch(() => {});
          await sleep(600);
          for (let round = 0; round < 10 && !clicked.ok; round += 1) {
            clicked = await clickExactInPanel(value);
            if (clicked.ok) break;
            const moved = await scrollPanel();
            if (!moved) break;
            await sleep(250);
          }
        }
        if (clicked.ok) how = clicked.how;
      }
      if (clicked.ok) {
        // 等页面把选中值写回，而不是固定等 0.9s
        const readBackOnce = async (timeoutMs = 3000) => {
          const w = await waitUntil(async () => {
            const got = await readAttr(page, label).catch(() => null);
            return got && got.includes(value) ? got : null;
          }, { timeoutMs, intervalMs: 250, label: "attr-readback" });
          return w.value || await readAttr(page, label).catch(() => null);
        };
        lastGot = await readBackOnce();
        ok = (lastGot || "").includes(value);
        // 不同字段接受的点击方式不同（实测同一页上有的只认真实鼠标点击、有的只认 DOM click）：
        // 真实点击无效时依次退到 DOM click、键盘输入+Enter，再判定失败。
        if (!ok) {
          const domOk = await page.evaluate((v) => {
            const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
            const panels = [...document.querySelectorAll("[class*=dropdownPanel], [class*=dropdownMain], [class*=PP_outerWrapper]")]
              .filter((e) => e.offsetParent && !/立即体验|换背景/.test(e.innerText || ""))
              .sort((a, b) => (a.innerText || "").length - (b.innerText || "").length);
            const scope = panels[0] || document.body;
            const els = [...scope.querySelectorAll("*")].filter((el) => el.offsetParent && norm(el.textContent) === norm(v));
            if (!els.length) return false;
            els[els.length - 1].click();
            return true;
          }, value).catch(() => false);
          if (domOk) {
            how = "dom_click";
            lastGot = await readBackOnce(2000);
            ok = (lastGot || "").includes(value);
          }
          if (!ok) {
            await page.keyboard.insertText(String(value)).catch(() => {});
            await sleep(400);
            await page.keyboard.press("Enter").catch(() => {});
            how = "keyboard";
            lastGot = await readBackOnce(2500);
            ok = (lastGot || "").includes(value);
          }
        }
        if (!ok) {
          // 三种点法都无效：**不再重复点击**（多选字段再点一次会把刚选的值取消掉），记 needReview 交人工。
          how = "readback_mismatch";
          lastGot = await readAttr(page, label).catch(() => lastGot);
          break;
        }
      } else {
        ok = false;
        lastGot = null;
        await page.evaluate((lab) => {
          const norm = (x) => (x || "").replace(/\s+/g, " ").trim();
          const nodes = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter((e) => e.offsetParent);
          for (const n of nodes) {
            if (norm(n.querySelector("label")?.innerText || "").replace(/^重要\s*/, "") !== lab) continue;
            const inp = n.querySelector("input");
            if (inp && inp.offsetParent) {
              const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
              setter.call(inp, "");
              inp.dispatchEvent(new Event("input", { bubbles: true }));
            }
            return;
          }
        }, label).catch(() => {});
      }
      // 无论成败都关掉下拉：否则下一个属性点击会命中上一个属性残留的面板（实测「适用场景」因此取到「功能特点」的选项）
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(400);
      // 点「商品标题」标签左上角的空白处关闭下拉（不要点页面顶部：会命中品牌下拉并误选）
      {
        const p = await page.evaluate(() => {
          const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
          const el = [...document.querySelectorAll("*")].find((e) => e.offsetParent && !e.children.length && /商品标题/.test(norm(e.textContent)));
          if (!el) return null;
          el.scrollIntoView({ block: "center" });
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.x + 2), y: Math.round(r.y + 2) };
        }).catch(() => null);
        if (p) await page.mouse.click(p.x, p.y, { label: "close dropdown safely" }).catch(() => {});
      }
      await sleep(300);
    }

    // ★★ 出包报告4 2026-12-09（P0）：**多选属性补齐剩余值**
    //   上面只处理了 arr[0]（能处理长列表搜索、多种点击退化），
    //   多选控件还需要把 arr[1..] 也点上（先读已选，避免点成取消）。
    let multi = null;
    if (ok && Array.isArray(arr) && arr.length > 1 && !notOnPage) {
      multi = await fillExtraMultiValues(page, label, arr).catch(() => null);
      if (multi) {
        lastGot = (await readAttr(page, label).catch(() => lastGot)) || lastGot;
        if ((multi.missing || []).length) {
          ok = false;               // 有缺值 → 交 needReview（不再默默丢）
          how = "multi_partial";
        }
      }
    }

    const r = { label, value, got: lastGot, ok, how: ok ? how : "failed" };
    if (multi) r.multi = multi;

    // ★★ P1-12 扩展（第二轮，reviewer 2026-12-08）：**页面无此属性时，连日志都不打**。
    //   上一轮只修了 needReview（不报噪音），但每个这类属性仍会单独打一行
    //   `⑤ 属性 商品名称 = {"ok":false,...}` → 仍然是噪音；
    //   而且 notOnPage 时还会去采一遍 options（页面没这行，采到的是别的下拉残留）——白干。
    //   现在：不采 options、不打日志，只进 skippedNotOnPage；最后由上层汇总成一行。
    if (notOnPage) {
      results.push(r);
      skippedNotOnPage.push(r);
    } else {
      if (!ok) {
        // ★ P1-11：新返回 {options, scoped}
        const _opts = await readDropdownOptions(page).catch(() => ({ options: [], scoped: false }));
        r.options = (_opts && _opts.options) || [];
        r.optionsScoped = !!(_opts && _opts.scoped);
      }
      results.push(r);
      if (!ok) needReview.push(r);
      log("⑤ 属性 " + label + " =", JSON.stringify(r));
    }
  }
  return { ok: needReview.length === 0, results, needReview, skippedNotOnPage };
}


/**
 * ★★ 出包报告2 2026-12-09（P0-2）：**复合属性填值**
 *   页面结构：一个 form item 内有 N 个输入框，如「尺寸 = [长] × [宽] × [厚] mm」
 *   入参：items = [{ label: '尺寸', subs: { '长': '800', '宽': '100', '厚': '15' } }]
 *   写法：按 placeholder 对应 sub；对不上就按顺序兜底
 */
export async function fillCompositeAttrs(page, items) {
  const out = [];
  for (const it of items || []) {
    const label = String(it.label || '');
    const subs = it.subs || {};
    const r = await page
      .evaluate(
        ({ lab, vals }) => {
          const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
          const cleanLab = (t) => norm(t).replace(/^[*＊]/, '').replace(/^重要\s*/, '').trim();
          const nodes = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter(
            (e) => e.offsetParent,
          );
          for (const n of nodes) {
            if (cleanLab(n.querySelector('label')?.innerText || '') !== lab) continue;
            const inps = [...n.querySelectorAll('input')].filter(
              (e) => e.offsetParent && e.type !== 'checkbox' && e.type !== 'radio' && e.type !== 'file',
            );
            if (inps.length < 2) return { ok: false, reason: 'not_composite', count: inps.length };

            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            const keys = Object.keys(vals);
            const done = [];
            for (let i = 0; i < inps.length; i++) {
              const inp = inps[i];
              const ph = norm(inp.placeholder || '');
              // ① placeholder 匹配 ② 按顺序兜底
              let v = vals[ph];
              if (v === undefined) v = vals[keys[i]];
              if (v === undefined || v === null || v === '') continue;
              const want = String(v);
              if (String(inp.value) !== want) {
                setter.call(inp, want);
                inp.dispatchEvent(new Event('input', { bubbles: true }));
                inp.dispatchEvent(new Event('change', { bubbles: true }));
                inp.dispatchEvent(new Event('blur', { bubbles: true }));
              }
              done.push({ ph, v: want });
            }
            return { ok: done.length === inps.length, count: inps.length, done };
          }
          return { ok: false, reason: 'not_found' };
        },
        { lab: label, vals: subs },
      )
      .catch((e) => ({ ok: false, reason: String((e && e.message) || e).slice(0, 120) }));

    // 回读核实
    let readback = null;
    if (r && r.ok) {
      readback = await page
        .evaluate((lab) => {
          const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
          const cleanLab = (t) => norm(t).replace(/^[*＊]/, '').replace(/^重要\s*/, '').trim();
          const nodes = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter(
            (e) => e.offsetParent,
          );
          for (const n of nodes) {
            if (cleanLab(n.querySelector('label')?.innerText || '') !== lab) continue;
            return [...n.querySelectorAll('input')]
              .filter((e) => e.offsetParent && e.type !== 'checkbox' && e.type !== 'radio' && e.type !== 'file')
              .map((e) => ({ ph: norm(e.placeholder || ''), v: String(e.value || '') }));
          }
          return null;
        }, label)
        .catch(() => null);
    }
    out.push({ label, ...r, readback });
  }
  return { ok: (out || []).every((x) => x.ok), results: out };
}

/** 满件折扣（满N件 X 折）：定位 label → 同行数字输入 → 写值 → 回读 */
export async function fillFullDiscount(page, value = 9.9, { pieces = 2 } = {}) {
  const found = await page
    .evaluate(() => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const vis = (e) => !!(e && e.offsetParent);
      // label 可能是「*满件折扣 ?」这种带星号/图标的节点（不是纯叶子）→ 取包含关键词的最短元素
      const lab = [...document.querySelectorAll("*")]
        .filter((e) => vis(e) && /满件折扣/.test(norm(e.textContent)))
        .sort((a, b) => norm(a.textContent).length - norm(b.textContent).length)[0];
      if (!lab) return null;
      let row = lab;
      for (let i = 0; i < 6 && row; i++) {
        row = row.parentElement;
        if (!row) break;
        const ins = [...row.querySelectorAll("input")].filter(vis).filter((x) => x.type === "text" || x.type === "number");
        if (!ins.length) continue;
        const t = ins.find((x) => !/请选择/.test(x.placeholder || "")) || ins[0];
        t.setAttribute("data-ego", "fullDisc");   // 打下标记，读回时按标记取（不依赖 label 可见性）
        t.scrollIntoView({ block: "center" });
        const r = t.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), cur: t.value };
      }
      return null;
    })
    .catch(() => null);
  if (!found) return { ok: false, reason: "label_not_found" };

  if (String(found.cur) === String(value)) return { ok: true, already: true, value: found.cur };

  await page.mouse.click(found.x, found.y, { label: "full discount" });
  await new Promise((r) => setTimeout(r, 300));
  await page.keyboard.press("Control+a").catch(() => {});
  await page.keyboard.press("Backspace").catch(() => {});
  await page.keyboard.insertText(String(value));
  await new Promise((r) => setTimeout(r, 500));
  await page.keyboard.press("Tab").catch(() => {});
  await new Promise((r) => setTimeout(r, 800));

  const got = await page
    .evaluate(() => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const vis = (e) => !!(e && e.offsetParent);
      // label 可能是「*满件折扣 ?」这种带星号/图标的节点（不是纯叶子）→ 取包含关键词的最短元素
      const lab = [...document.querySelectorAll("*")]
        .filter((e) => vis(e) && /满件折扣/.test(norm(e.textContent)))
        .sort((a, b) => norm(a.textContent).length - norm(b.textContent).length)[0];
      // ① 优先按标记读（写入时的那个 input，最可靠）
      const marked = document.querySelector('input[data-ego="fullDisc"]');
      if (marked) return marked.value;
      // ② 兜底：按 label 找（这里**不做可见性过滤**，Tab 之后页面可能已滚动）
      if (!lab) return null;
      let row = lab;
      for (let i = 0; i < 6 && row; i++) {
        row = row.parentElement;
        if (!row) break;
        const ins = [...row.querySelectorAll("input")].filter((x) => x.type === "text" || x.type === "number");
        if (!ins.length) continue;
        return ins[0].value;
      }
      return null;
    })
    .catch(() => null);
  return { ok: String(got) === String(value), value: got, want: String(value) };
}

/** 数字直填属性（厚度等）：定位 label 的 form-item → input 写值 */
export async function fillDirectAttrs(page, pairs) {
  return page.evaluate((arr) => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    const out = [];
    for (const { label, value } of arr) {
      let done = false;
      const nodes = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter((e) => e.offsetParent);
      for (const n of nodes) {
        if (norm(n.querySelector("label")?.innerText || "").replace(/^重要\s*/, "") !== label) continue;
        const inp = [...n.querySelectorAll("input")].find((e) => e.offsetParent && e.type !== "file" && !/请选择/.test(e.placeholder || ""));
        if (!inp) { out.push({ label, value: null, how: "skip_dropdown" }); done = true; break; }
        if (String(inp.value) !== String(value)) {
          setter.call(inp, String(value));
          inp.dispatchEvent(new Event("input", { bubbles: true }));
          inp.dispatchEvent(new Event("change", { bubbles: true }));
          inp.dispatchEvent(new Event("blur", { bubbles: true }));
        }
        out.push({ label, value: inp.value, how: "direct_input" });
        done = true;
        break;
      }
      if (!done) out.push({ label, value: null, how: "not_found" });
    }
    return out;
  }, pairs);
}


/**
 * ★ L4（上架层报告 2026-12-05）：日期选择器
 *   现象：生产日期是 readOnly 输入框（placeholder=选择时间），点开弹日历，当下拉填必失败
 *   作法：真实鼠标点开 → 找日历弹层 → 点目标日期（默认当天）→ 回读
 *   参数：pairs = [{label, value:'2026-12-05' 或 'today' 或 '-'}]
 */
export async function fillDateAttrs(page, pairs) {
  const out = [];
  for (const { label, value } of pairs || []) {
    const want = !value || value === '-' ? '' : String(value);
    let done = null;
    // 1) 定位该属性行的日期框并点开
    const pos = await page
      .evaluate((lab) => {
        const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
        const vis = (e) => !!(e && e.offsetParent);
        const nodes = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter(vis);
        for (const n of nodes) {
          if (norm(n.querySelector('label')?.innerText || '').replace(/^\u91cd\u8981/, '') !== lab) continue;
          const inp = [...n.querySelectorAll('input')].find((e) => vis(e) && (e.readOnly || /\u9009\u62e9\u65f6\u95f4|\u9009\u62e9\u65e5\u671f/.test(e.placeholder || '')));
          if (!inp) continue;
          inp.scrollIntoView({ block: 'center' });
          const r = inp.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        }
        return null;
      }, label)
      .catch(() => null);
    if (!pos) {
      out.push({ label, value: null, how: 'date_input_not_found' });
      continue;
    }
    await page.mouse.click(pos.x, pos.y, { label: 'date-open ' + label }).catch(() => {});
    await sleep(700);
    // 2) 日历弹层 —— ★ L4 按修复说明的选择器：[class*="cell"] 且排除 [class*="disabled"]
    //   （彩负：直接改 readOnly value 不行，React 会还原；必须点日历）
    let picked = await page
      .evaluate((w) => {
        const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
        const vis = (e) => !!(e && e.offsetParent);
        const day = String(w || '').match(/(\d{1,2})$/);
        const wantDay = day ? Number(day[1]) : null;
        // ① 「今天」按钮
        const today = [...document.querySelectorAll('button,span,div,a,li')].filter(
          (e) => vis(e) && !e.children.length && /^(\u4eca\u5929|\u5f53\u5929)$/.test(norm(e.textContent)),
        )[0];
        if (today) {
          today.click();
          return 'today';
        }
        // ② 日历格：[class*="cell"]，排除 disabled 和邻月
        let cells = [...document.querySelectorAll('[class*="cell"]')].filter((e) => {
          if (!vis(e)) return false;
          const cls = String(e.className || '');
          if (/disabled|disabledDate|outside|prev|next/i.test(cls)) return false;
          const t = norm(e);
          return /^\d{1,2}$/.test(t);
        });
        if (wantDay) {
          const hit = cells.find((e) => Number(norm(e)) === wantDay);
          if (hit) {
            hit.click();
            return 'cell:' + wantDay;
          }
        }
        // ③ 没有 wantDay（如传 '-' 表示今天）→ 点当前选中/最后一个可点日
        if (!wantDay && cells.length) {
          const sel = cells.find((e) => /selected|active|today/i.test(String(e.className || ''))) || cells[cells.length - 1];
          if (sel) {
            sel.click();
            return 'cell:auto';
          }
        }
        return null;
      }, want)
      .catch(() => null);
    await sleep(600);
    // 3) 可能还有「确认」
    await page
      .evaluate(() => {
        const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
        const vis = (e) => !!(e && e.offsetParent);
        const ok = [...document.querySelectorAll('button')].filter((e) => vis(e) && /^(\u786e\u5b9a|\u786e\u8ba4|OK)$/.test(norm(e.textContent)));
        if (ok.length) ok[ok.length - 1].click();
      })
      .catch(() => {});
    await sleep(500);
    // 4) 回读
    const back = await page
      .evaluate((lab) => {
        const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
        const vis = (e) => !!(e && e.offsetParent);
        const nodes = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter(vis);
        for (const n of nodes) {
          if (norm(n.querySelector('label')?.innerText || '').replace(/^\u91cd\u8981/, '') !== lab) continue;
          const inp = [...n.querySelectorAll('input')].find((e) => vis(e));
          return inp ? String(inp.value || '') : null;
        }
        return null;
      }, label)
      .catch(() => null);
    done = back;
    // ★ ★ L4 兜底：日历点不到 → 按 label 文本定位最近的 input 强制设值
    let _diag = null;
    if (!done) {
      const _today = new Date();
      const _ymd = _today.getFullYear() + '-' + String(_today.getMonth() + 1).padStart(2, '0') + '-' + String(_today.getDate()).padStart(2, '0');
      _diag = await page
        .evaluate((a) => {
          const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          const want = String(a.label || '').trim();
          // 不依赖 form-item 结构：直接找文本等于或包含 label 的最小元素
          const cands = [...document.querySelectorAll('label,span,div,p,td,th')].filter((e) => {
            const t = norm(e).replace(/^\*+/, '').replace(/^\u91cd\u8981/, '').trim();
            if (t !== want) return false;
            return ![...e.children].some((c) => {
              const ct = norm(c).replace(/^\u91cd\u8981/, '').trim();
              return ct === want;
            });
          });
          for (const lab of cands) {
            let row = lab;
            for (let k = 0; k < 5 && row; k++) {
              row = row.parentElement;
              if (!row) break;
              const inp = [...row.querySelectorAll('input')].find((x) => !/checkbox|radio|file/.test(x.type || ''));
              if (!inp) continue;
              try {
                setter.call(inp, a.ymd);
                inp.dispatchEvent(new Event('input', { bubbles: true }));
                inp.dispatchEvent(new Event('change', { bubbles: true }));
                inp.dispatchEvent(new Event('blur', { bubbles: true }));
              } catch (e) {
                return { ok: false, where: 'setter', err: String(e && e.message) };
              }
              return { ok: true, value: String(inp.value || ''), ph: inp.placeholder || '', ro: !!inp.readOnly, depth: k };
            }
          }
          return { ok: false, where: 'label_not_found', cands: cands.length, want };
        }, { label, ymd: _ymd })
        .catch((e) => ({ ok: false, where: 'evaluate_threw', err: String((e && e.message) || e) }));
      if (_diag && _diag.ok && _diag.value) {
        done = _diag.value;
        picked = 'forced:' + _ymd;
      }
      console.log('[上架] ⑤ 日期兜底诊断 =', JSON.stringify(_diag || {}).slice(0, 240));
    }
    out.push({ label, value: done, how: done ? 'date:' + picked : 'date_failed:' + picked });
  }
  return out;
}


/**
 * ★★ v1.1.88（用户 2026-12-05：「你填不到吗」）：页面上有、但素材包里没有的**必填下拉**
 *   不能默默看着它空着——回读页面 → 点开 → 选第一个合法选项 → 回读确认
 *   适用：是否为特殊用途化妆品、其他动态出现的必填下拉
 * @param {object} opts { skipLabels?: string[], chooseText?: {label: string} }
 */
export async function fillPageOnlyRequired(page, { skipLabels = [], chooseText = {} } = {}) {
  const done = [];
  // 1) 回读页面：找「必填 + 值为空」的 form-item
  const empties = await page
    .evaluate(() => {
      const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
      const vis = (e) => !!(e && e.offsetParent);
      const out = [];
      const items = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter(vis);
      for (const it of items) {
        const labEl = it.querySelector('label');
        let name = norm(labEl ? labEl.innerText : '').replace(/^[*\uff0a\s]+/, '').replace(/^\u91cd\u8981\s*/, '').trim();
        if (!name || name.length > 20) continue;
        const rawLab = norm(labEl ? labEl.innerText : '');
        const required = /^[*\uff0a]/.test(rawLab) || /\u91cd\u8981/.test(rawLab) || !!it.querySelector('[class*="required"]');
        if (!required) continue;
        // 值：input.value 或 已选文本
        const inputs = [...it.querySelectorAll('input')].filter(vis);
        const hasValue = inputs.some((i) => String(i.value || '').trim());
        const selText = [...it.querySelectorAll('[class*="selected"], [class*="Selected"], [class*="value"]')].map((e) => norm(e)).filter(Boolean)[0] || '';
        if (hasValue || selText) continue;
        // 控件：input 还是自定义下拉
        const trigger = it.querySelector('[class*="select"], [role="combobox"], [class*="Select"]') || inputs[0] || null;
        out.push({
          label: name,
          hasInput: inputs.length > 0,
          triggerTag: trigger ? (trigger.tagName || '').toLowerCase() : '',
        });
      }
      return out;
    })
    .catch(() => []);

  // ★ 诊断：打印页面上所有 form-item 的状态（label / required / 是否有值）
  try {
    const _dump = await page.evaluate(() => {
      const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
      const vis = (e) => !!(e && e.offsetParent);
      const out = [];
      const items = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')];
      for (const it of items) {
        const labEl = it.querySelector('label');
        const name = norm(labEl ? labEl.innerText : '').replace(/^[*\uff0a\s]+/, '').replace(/^\u91cd\u8981\s*/, '').trim();
        if (!name) continue;
        const rawLab = norm(labEl ? labEl.innerText : '');
        const inputs = [...it.querySelectorAll('input')];
        out.push({
          id: it.id || '',
          label: name.slice(0, 20),
          visible: vis(it),
          required: /^[*\uff0a]/.test(rawLab) || /\u91cd\u8981/.test(rawLab),
          inputCount: inputs.length,
          values: inputs.map((i) => String(i.value || '').trim()).filter(Boolean).slice(0, 3),
        });
      }
      return out;
    }).catch(() => []);
    const _reqEmpty = (_dump || []).filter((x) => x.required && !x.values.length);
    console.log('[上架] ⑤ 页面必填诊断 = 总 ' + (_dump || []).length + ' 项，必填且空 ' + _reqEmpty.length + ' 项: ' + JSON.stringify(_reqEmpty).slice(0, 400));
  } catch (e) {}

  for (const e of empties) {
    if (skipLabels.includes(e.label)) continue;
    if (done.some((d) => d.label === e.label)) continue;
    // 2) 点开（真实鼠标）
    const pos = await page
      .evaluate((lab) => {
        const norm = (x) => ((x && (x.innerText || x.textContent)) || '').replace(/\s+/g, ' ').trim();
        const vis = (x) => !!(x && x.offsetParent);
        const items = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter(vis);
        for (const it of items) {
          const labEl = it.querySelector('label');
          const name = norm(labEl ? labEl.innerText : '').replace(/^[*\uff0a\s]+/, '').replace(/^\u91cd\u8981\s*/, '').trim();
          if (name !== lab) continue;
          const t = it.querySelector('[class*="select"], [role="combobox"], input') || it;
          t.scrollIntoView({ block: 'center' });
          const r = t.getBoundingClientRect();
          return { x: Math.round(r.x + Math.min(60, r.width / 2)), y: Math.round(r.y + r.height / 2) };
        }
        return null;
      }, e.label)
      .catch(() => null);
    if (!pos) continue;
    await page.mouse.click(pos.x, pos.y, { label: 'req-open ' + e.label }).catch(() => {});
    await sleep(700);
    // 3) 选一个选项：优先 chooseText[label]，否则第一个可见 option
    const picked = await page
      .evaluate((wanted) => {
        const norm = (x) => ((x && (x.innerText || x.textContent)) || '').replace(/\s+/g, ' ').trim();
        const vis = (x) => !!(x && x.offsetParent);
        const opts = [...document.querySelectorAll('[role="option"], li, [class*="option"], [class*="Option"]')]
          .filter((x) => vis(x) && norm(x) && norm(x).length <= 20)
          .filter((x) => !/\u8bf7\u9009\u62e9|\u52a0\u8f7d/.test(norm(x)));
        if (!opts.length) return null;
        let hit = wanted ? opts.find((x) => norm(x) === wanted || norm(x).includes(wanted)) : null;
        if (!hit) {
          // 常见合法值优先：否 / 不是 / 普通
          hit = opts.find((x) => /^(\u5426|\u4e0d\u662f|\u666e\u901a\u5546\u54c1)$/.test(norm(x))) || opts[0];
        }
        hit.click();
        return norm(hit);
      }, chooseText[e.label] || '')
      .catch(() => null);
    await sleep(600);
    // 4) 回读
    const back = await page
      .evaluate((lab) => {
        const norm = (x) => ((x && (x.innerText || x.textContent)) || '').replace(/\s+/g, ' ').trim();
        const vis = (x) => !!(x && x.offsetParent);
        const items = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter(vis);
        for (const it of items) {
          const labEl = it.querySelector('label');
          const name = norm(labEl ? labEl.innerText : '').replace(/^[*\uff0a\s]+/, '').replace(/^\u91cd\u8981\s*/, '').trim();
          if (name !== lab) continue;
          const v = [...it.querySelectorAll('input')].map((i) => String(i.value || '').trim()).filter(Boolean)[0]
            || [...it.querySelectorAll('[class*="selected"], [class*="Selected"]')].map((e) => norm(e)).filter(Boolean)[0]
            || '';
          return v;
        }
        return '';
      }, e.label)
      .catch(() => '');
    done.push({ label: e.label, picked, value: back, ok: !!back });
  }
  return done;
}


/**
 * ★★ v1.1.89（用户 2026-12-05）：侦察前把下拉都选第一个选项
 *   为什么：平台有动态必填（如面膜的「是否为特殊用途化妆品」），
 *   它在「产地」选完后才出现；侦察时属性全空 → 永远抓不到
 *   做法：逐个 form-item → 点开下拉 → 选第一个选项（不动文本输入框）
 */
export async function prefillDropdownsForRecon(page, { maxItems = 25 } = {}) {
  const done = [];
  // 先回读有哪些下拉要填
  const targets = await page
    .evaluate((max) => {
      const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
      const vis = (e) => !!(e && e.offsetParent);
      const out = [];
      const items = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter(vis);
      for (const it of items) {
        if (out.length >= max) break;
        const labEl = it.querySelector('label');
        const name = norm(labEl ? labEl.innerText : '').replace(/^[*\uff0a\s]+/, '').replace(/^\u91cd\u8981\s*/, '').trim();
        if (!name || name.length > 20) continue;
        // 只填下拉（placeholder 含「请选择」或有 select 结构），不动文本框
        const inp = [...it.querySelectorAll('input')].filter(vis)[0];
        const ph = inp ? String(inp.placeholder || '') : '';
        const hasSel = !!it.querySelector('[class*="select"], [role="combobox"]');
        if (!hasSel && !/\u8bf7\u9009\u62e9/.test(ph)) continue;
        if (inp && String(inp.value || '').trim()) continue;
        const t = it.querySelector('[class*="select"], [role="combobox"], input') || it;
        t.scrollIntoView({ block: 'center' });
        const r = t.getBoundingClientRect();
        out.push({ label: name, x: Math.round(r.x + Math.min(60, r.width / 2)), y: Math.round(r.y + r.height / 2) });
      }
      return out;
    }, maxItems)
    .catch(() => []);

  for (const tg of targets) {
    await page.mouse.click(tg.x, tg.y, { label: 'prefill ' + tg.label }).catch(() => {});
    await sleep(500);
    const picked = await page
      .evaluate(() => {
        const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
        const vis = (e) => !!(e && e.offsetParent);
        const opts = [...document.querySelectorAll('[role="option"], li, [class*="option"]')].filter((e) => {
          if (!vis(e)) return false;
          const t = norm(e);
          return t && t.length <= 20 && !/\u8bf7\u9009\u62e9|\u52a0\u8f7d|\u6682\u65e0/.test(t);
        });
        if (!opts.length) return null;
        opts[0].click();
        return norm(opts[0]);
      })
      .catch(() => null);
    await sleep(400);
    if (picked) done.push({ label: tg.label, picked });
    // 关掉可能剩下的浮层
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(150);
  }
  return done;
}


/**
 * ★ 短期诊断：dump 尺码区的 DOM（tab / checkbox / placeholder）
 *   用来查清楚「中国码 S/M/L/XL/2XL/3XL」在哪里、怎么点
 */
export async function dumpSizeZone(page) {
  return page.evaluate(() => {
    const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
    const vis = (e) => !!(e && e.offsetParent);
    // 1) 找「尺码」label
    const lab = [...document.querySelectorAll('div,span,label,td,th')].filter(
      (e) => vis(e) && !e.children.length && /^\u5c3a\u7801$/.test(norm(e)),
    )[0];
    if (!lab) return { ok: false, where: 'no_label' };
    // 2) 往父级走 3~8 层，取「第一个包含 checkbox 或 tab 的容器」
    let block = lab;
    let found = null;
    for (let k = 1; k <= 8; k++) {
      block = block.parentElement;
      if (!block) break;
      const cb = block.querySelectorAll('input[type="checkbox"]').length;
      const tabs = block.querySelectorAll('[class*="tab"], [class*="Tab"]').length;
      const txt = norm(block);
      if (cb > 0 || tabs > 0 || /\u4e2d\u56fd\u7801|\u6b27\u7801|\u7f8e\u7801|\u901a\u7528/.test(txt)) {
        found = { depth: k, cb, tabs, len: txt.length };
        break;
      }
    }
    if (!block) return { ok: false, where: 'no_parent' };
    const t = norm(block);
    // tab
    const tabs = [...block.querySelectorAll('*')]
      .filter((e) => vis(e) && !e.children.length && /^(\u901a\u7528|\u4e2d\u56fd\u7801|\u6b27\u7801|\u82f1\u7801|\u5fb7\u7801|\u7f8e\u7801|\u5747\u7801|\u65e5\u672c\u7801|\u97e9\u56fd\u7801)$/.test(norm(e)))
      .map((e) => {
        const r = e.getBoundingClientRect();
        return { t: norm(e), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), cls: String(e.className || '').slice(0, 40) };
      });
    // checkbox + 上下文
    const cbs = [...block.querySelectorAll('input[type="checkbox"]')].filter(vis).map((cb) => {
      let p = cb.closest('label,div,li,tr,span');
      let txt = '';
      for (let k = 0; k < 4 && p; k++) {
        const x = norm(p);
        if (x && x.length <= 30) {
          txt = x;
          break;
        }
        p = p.parentElement;
      }
      const r = cb.getBoundingClientRect();
      return { text: txt, checked: !!cb.checked, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    // 像尺码值的可点文本
    const optLike = [...block.querySelectorAll('*')]
      .filter((e) => vis(e) && !e.children.length)
      .map((e) => norm(e))
      .filter((x) => x && x.length <= 20 && /^(S|M|L|XL|XXL|2XL|3XL|4XL|5XL|\d{2,3}\/\d{2,3}[A-Z]?)$/.test(x));
    // 输入框
    const inputs = [...block.querySelectorAll('input')].filter(vis).map((e) => ({ ph: e.placeholder || '', type: e.type, ro: !!e.readOnly }));
    return {
      ok: true,
      found,
      depth: found ? found.depth : null,
      textHead: t.slice(0, 300),
      tabs,
      checkboxCount: cbs.length,
      checkboxes: cbs.slice(0, 40),
      optionLike: [...new Set(optLike)].slice(0, 40),
      inputs: inputs.slice(0, 10),
    };
  }).catch((e) => ({ ok: false, err: String(e && e.message) }));
}



/**
 * ★★ 服饰类尺码区（用户 2026-12-07）：
 *   结构：[radio: 中国码/通用/欧码/英码/德码/美码/均码] + [checkbox: XXS XS S M L XL 2XL 3XL 4XL 5XL 6XL]
 *   做法：先点「中国码」radio → 等选项刷新 → 按文本勾选 S/M/L/XL/2XL/3XL → 回读
 */
export async function fillSizeZone(page, values, { template = '\u4e2d\u56fd\u7801' } = {}) {
  const wants = (values || []).map((x) => String(x).trim()).filter(Boolean);
  const out = { label: '\u5c3a\u7801', template, want: wants.length, picked: [], filled: [], missed: [] };
  if (!wants.length) return { ...out, skipped: 'no_values' };

  // 1) 找尺码区（从「尺码」label 往上 8 层找含 radio/checkbox 的容器）
  const zone = await page
    .evaluate(() => {
      const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
      const vis = (e) => !!(e && e.offsetParent);
      const lab = [...document.querySelectorAll('div,span,label,td,th')].filter(
        (e) => vis(e) && !e.children.length && /^\u5c3a\u7801$/.test(norm(e)),
      )[0];
      if (!lab) return null;
      let b = lab;
      for (let k = 1; k <= 8; k++) {
        b = b.parentElement;
        if (!b) break;
        if (b.querySelectorAll('input[type="checkbox"]').length > 0) break;
      }
      if (!b) return null;
      b.scrollIntoView({ block: 'center' });
      const radios = [...b.querySelectorAll('input[type="radio"]')].filter(vis).map((r, i) => {
        let p = r.closest('label,div,span,li');
        let txt = '';
        for (let k = 0; k < 4 && p; k++) {
          const x = norm(p);
          if (x && x.length <= 12) {
            txt = x;
            break;
          }
          p = p.parentElement;
        }
        const rc = r.getBoundingClientRect();
        return { i, text: txt, checked: !!r.checked, x: Math.round(rc.x + rc.width / 2), y: Math.round(rc.y + rc.height / 2) };
      });
      return { radios };
    })
    .catch(() => null);

  if (!zone) return { ...out, ok: false, reason: 'size_zone_not_found' };

  // 2) 点目标模板 radio（已选就跳过）
  const tgt = (zone.radios || []).find((r) => r.text === template);
  if (tgt && !tgt.checked) {
    await page.mouse.click(tgt.x, tgt.y, { label: 'size-template ' + template }).catch(() => {});
    await sleep(900);
    out.picked.push(template);
  } else if (tgt && tgt.checked) {
    out.picked.push(template + '(already)');
  }

  // 3) 勾选尺码 checkbox（按文本精确匹配，排除「全选」）
  for (const v of wants) {
    const hit = await page
      .evaluate((want) => {
        const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
        const vis = (e) => !!(e && e.offsetParent);
        const lab = [...document.querySelectorAll('div,span,label,td,th')].filter(
          (e) => vis(e) && !e.children.length && /^\u5c3a\u7801$/.test(norm(e)),
        )[0];
        if (!lab) return null;
        let b = lab;
        for (let k = 1; k <= 8; k++) {
          b = b.parentElement;
          if (!b) break;
          if (b.querySelectorAll('input[type="checkbox"]').length > 0) break;
        }
        if (!b) return null;
        const cbs = [...b.querySelectorAll('input[type="checkbox"]')].filter(vis);
        for (const cb of cbs) {
          let p = cb.closest('label,div,li,tr,span');
          let txt = '';
          for (let k = 0; k < 4 && p; k++) {
            const x = norm(p);
            if (x && x.length <= 12) {
              txt = x;
              break;
            }
            p = p.parentElement;
          }
          if (txt === want) {
            const rc = cb.getBoundingClientRect();
            return { x: Math.round(rc.x + rc.width / 2), y: Math.round(rc.y + rc.height / 2), checked: !!cb.checked, text: txt };
          }
        }
        return null;
      }, v)
      .catch(() => null);
    if (!hit) {
      out.missed.push(v);
      continue;
    }
    if (!hit.checked) {
      await page.mouse.click(hit.x, hit.y, { label: 'size-pick ' + v }).catch(() => {});
      await sleep(350);
    }
    out.filled.push(v);
  }

  // 4) 回读：已勾的尺码文本
  const back = await page
    .evaluate(() => {
      const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
      const vis = (e) => !!(e && e.offsetParent);
      const lab = [...document.querySelectorAll('div,span,label,td,th')].filter(
        (e) => vis(e) && !e.children.length && /^\u5c3a\u7801$/.test(norm(e)),
      )[0];
      if (!lab) return [];
      let b = lab;
      for (let k = 1; k <= 8; k++) {
        b = b.parentElement;
        if (!b) break;
        if (b.querySelectorAll('input[type="checkbox"]').length > 0) break;
      }
      if (!b) return [];
      const got = [];
      for (const cb of [...b.querySelectorAll('input[type="checkbox"]')].filter(vis)) {
        if (!cb.checked) continue;
        let p = cb.closest('label,div,li,tr,span');
        for (let k = 0; k < 4 && p; k++) {
          const x = norm(p);
          if (x && x.length <= 12) {
            got.push(x);
            break;
          }
          p = p.parentElement;
        }
      }
      return got;
    })
    .catch(() => []);

  // ★★ 勾完码数后**立即**填尺码表（实测：晚了表就没了 / 页面滚走了）
  try {
    await sleep(2000);
    const _chartAll = SIZE_CHART_CN || {};
    const _chart = {};
    for (const sz of out.filled) {
      if (_chartAll[sz]) _chart[sz] = _chartAll[sz];
    }
    if (Object.keys(_chart).length) {
      out.sizeChart = await fillSizeChart(page, _chart).catch((e) => ({ ok: false, err: String(e.message).slice(0, 80) }));
      console.log('[上架] ⑤d 尺码表(内部) =', JSON.stringify(out.sizeChart).slice(0, 300));
    }
  } catch (e) {
    out.sizeChart = { err: String(e.message).slice(0, 60) };
  }

  // ★ 诊断：勾完码数后，页面上到底有没有「尺码表」
  try {
    const _pg = await page
      .evaluate(() => {
        const t = (document.body.innerText || '').replace(/\s+/g, ' ');
        const i = t.indexOf('\u5c3a\u7801\u8868');
        return {
          bodyLen: t.length,
          hasChartWord: i >= 0,
          around: i >= 0 ? t.slice(Math.max(0, i - 50), i + 300) : '',
          sizeSegs: (() => {
            const out = [];
            let k = 0;
            while (out.length < 6) {
              const j = t.indexOf('\u5c3a\u7801', k);
              if (j < 0) break;
              out.push(t.slice(Math.max(0, j - 20), j + 80));
              k = j + 2;
            }
            return out;
          })(),
          tables: [...document.querySelectorAll('table')].filter((x) => x.offsetParent).map((x) => (x.innerText || '').replace(/\s+/g, ' ').slice(0, 120)),
        };
      })
      .catch((e) => ({ err: String(e && e.message) }));
    console.log('[上架] ⑤d 勾完码数后 hasChart =', _pg && _pg.hasChartWord, '| tables =', (_pg && _pg.tables || []).length);
  } catch (e) {}

  return { ...out, ok: out.missed.length === 0, checked: back };
}


/**
 * ★ dump 尺码表区（勾完码数后出现）的结构
 *   形态：尺码(S/M/L/XL...) | 身高(cm) | 体重(kg) | 操作(上移/下移)
 *   每个格子是 input，可能有「区间值」checkbox（勾上填区间如 150-160）
 */
export async function dumpSizeChart(page) {
  return page.evaluate(() => {
    const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
    const vis = (e) => !!(e && e.offsetParent);
    const body = norm(document.body);
    const hasChart = /\u5c3a\u7801\u8868/.test(body) && /\u5c3a\u7801\u53c2\u6570|\u8eab\u9ad8\(cm\)|\u4f53\u91cd\(kg\)/.test(body);
    if (!hasChart) return { ok: false, where: 'no_size_chart' };
    // 找尺码表的 table
    const tables = [...document.querySelectorAll('table')].filter((t) => vis(t));
    const hits = tables.map((tb) => {
      const t = norm(tb).slice(0, 200);
      return { tb, t };
    }).filter((x) => /\u8eab\u9ad8|\u4f53\u91cd|\u5c3a\u7801/.test(x.t));
    if (!hits.length) return { ok: false, where: 'no_table', hasChart };
    const tb = hits[0].tb;
    const rows = [...tb.querySelectorAll('tr')].filter(vis).map((tr, ri) => {
      const cells = [...tr.querySelectorAll('th,td')];
      return {
        ri,
        head: cells.map((c) => norm(c).slice(0, 16)).slice(0, 6),
        inputs: cells.flatMap((c) => [...c.querySelectorAll('input')].filter(vis).map((i) => ({ ph: i.placeholder || '', type: i.type, val: String(i.value || '') }))).slice(0, 8),
      };
    });
    // 参数复选框
    const params = [...document.querySelectorAll('label,input[type="checkbox"]')].filter(vis)
      .map((e) => {
        const cb = e.tagName === 'INPUT' ? e : e.querySelector('input[type="checkbox"]');
        const txt = norm(e).slice(0, 20);
        if (!cb || !/\uff08|cm|kg|\)/.test(txt)) return null;
        return { text: txt, checked: !!cb.checked };
      }).filter(Boolean).slice(0, 12);
    // 区间值
    const ranges = [...document.querySelectorAll('label,input[type="checkbox"]')].filter(vis)
      .map((e) => {
        const cb = e.tagName === 'INPUT' ? e : e.querySelector('input[type="checkbox"]');
        const txt = norm(e).slice(0, 16);
        if (!cb || !/\u533a\u95f4\u503c/.test(txt)) return null;
        return { text: txt, checked: !!cb.checked };
      }).filter(Boolean).slice(0, 6);
    return { ok: true, hasChart: true, tableCount: hits.length, rowCount: rows.length, rows: rows.slice(0, 10), params, ranges, tableText: norm(tb).slice(0, 300) };
  }).catch((e) => ({ ok: false, err: String(e && e.message) }));
}


/**
 * ★★ 服饰类尺码表（用户 2026-12-07）：勾完码数后出现的「尺码表」区
 *   结构：尺码(S/M/L/XL/2XL/3XL) | 身高(cm) | 体重(kg) | 操作
 *   未填会报「N个规格值尺码信息未填写正确」
 *   @param chart { S: {h:'150-160', w:'35-42.5'}, M: {...} }  （kg，不是斤）
 */
export async function fillSizeChart(page, chart) {
  const out = { filled: [], missed: [], paramsOn: [] };
  if (!chart || !Object.keys(chart).length) return { ...out, skipped: 'no_chart_data' };

  const findChart = () =>
    page.evaluate(() => {
      const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
      const vis = (e) => !!(e && e.offsetParent);
      const SIZE_RE = /^(XXS|XS|S|M|L|XL|2XL|3XL|4XL|5XL|6XL)$/;
      // ★★ 实测：**表头和数据行是两个独立的 table**
      //   table[0] = 表头（尺码 身高(cm) ...）
      //   table[1] = 数据行（S / M / L ...）  ← 要标记这个
      for (const old of [...document.querySelectorAll('[data-dsh-chart]')]) old.removeAttribute('data-dsh-chart');
      let headerTb = null;
      let dataTb = null;
      for (const tb of [...document.querySelectorAll('table')].filter(vis)) {
        const head = norm(tb.querySelector('tr') || tb);
        // 表头 table
        if (!headerTb && /\u8eab\u9ad8\(cm\)|\u4f53\u91cd\(kg\)/.test(head)) headerTb = tb;
        // 数据 table：有一行的第一列是尺码文本
        if (!dataTb) {
          for (const tr of [...tb.querySelectorAll('tr')].filter(vis)) {
            const c0 = tr.querySelector('td,th');
            if (c0 && SIZE_RE.test(norm(c0))) {
              dataTb = tb;
              break;
            }
          }
        }
      }
      const tb = dataTb || headerTb;
      if (!tb) return { ok: false, where: 'chart_table_not_found' };
      tb.setAttribute('data-dsh-chart', '1');
      const sample = [...tb.querySelectorAll('tr')].slice(0, 4).map((tr) => {
        const cells = [...tr.querySelectorAll('td,th')];
        return {
          n: cells.length,
          texts: cells.map((c) => norm(c).slice(0, 12)),
          inputs: cells.flatMap((c) => [...c.querySelectorAll('input')].filter(vis).map((i) => ({ type: i.type, ph: i.placeholder || '', v: String(i.value || '') }))).length,
        };
      });
      return { ok: true, head: norm(tb.querySelector('tr') || tb).slice(0, 80), isDataTable: !!dataTb, sample };
    });

  // 1) 定位尺码表（它在规格区最下面 → 需要先滚到底才渲染）
  let found = null;
  for (let k = 0; k < 10; k++) {
    // 先尝试滚到底部
    await page
      .evaluate(() => {
        const tb = document.querySelector('[data-dsh-chart]');
        if (tb) {
          tb.scrollIntoView({ block: 'center' });
          return;
        }
        // 没标记：滚到「自定义尺码排序」或页面底部
        const el = [...document.querySelectorAll('*')].filter(
          (e) => e.offsetParent && /\u81ea\u5b9a\u4e49\u5c3a\u7801\u6392\u5e8f|\u5c3a\u7801\u8868|\u5c3a\u7801\u53c2\u6570/.test(e.innerText || '') && (e.innerText || '').length < 800,
        )[0];
        if (el) el.scrollIntoView({ block: 'center' });
        else window.scrollTo(0, document.body.scrollHeight);
      })
      .catch(() => {});
    await sleep(1000);
    found = await findChart().catch(() => null);
    if (found && found.ok) break;
  }
  if (!found || !found.ok) return { ...out, ok: false, reason: 'chart_table_not_found' };

  // ★ 诊断：dump 尺码表实际行结构
  try {
  } catch (e) {}

  // 2) 滚到尺码表
  await page
    .evaluate(() => {
      const tb = document.querySelector('[data-dsh-chart]');
      if (tb) tb.scrollIntoView({ block: 'center' });
    })
    .catch(() => {});
  await sleep(800);

  // 3) 勾「区间值」与「身高/体重」（真实鼠标点 label 文字）
  const clickLabels = async (re, maxN) => {
    const hits = await page
      .evaluate((pattern) => {
        const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
        const vis = (e) => !!(e && e.offsetParent);
        const rx = new RegExp(pattern);
        const out = [];
        for (const lab of [...document.querySelectorAll('label')].filter(vis)) {
          const txt = norm(lab);
          if (!rx.test(txt) || txt.length > 18) continue;
          const cb = lab.querySelector('input[type="checkbox"]');
          if (!cb) continue;
          const r = lab.getBoundingClientRect();
          out.push({ checked: !!cb.checked, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), txt });
        }
        return out;
      }, re)
      .catch(() => []);
    let n = 0;
    for (const h of hits) {
      if (n >= maxN) break;
      if (!h.checked) {
        await page.mouse.click(h.x, h.y, { label: 'click ' + h.txt }).catch(() => {});
        await sleep(650);
        n++;
      }
      out.paramsOn.push(h.txt);
    }
    return hits.length;
  };

  await clickLabels('^\u533a\u95f4\u503c$', 4);   // 区间值（身高/体重各一个）
  await sleep(1200);
  await clickLabels('\u8eab\u9ad8|\u4f53\u91cd', 4);   // 参数复选
  await sleep(1200);

  // 4) 逐行填（先滚动 + 每个框单独取坐标）
  const cellPos = (size, k) =>
    page
      .evaluate((a) => {
        const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
        const vis = (e) => !!(e && e.offsetParent);
        const tb = document.querySelector('[data-dsh-chart]');
        if (!tb) return null;
        for (const tr of [...tb.querySelectorAll('tr')].filter(vis)) {
          const cells = [...tr.querySelectorAll('td,th')];
          if (cells.length < 2) continue;
          if (norm(cells[0]) !== a.size) continue;
          tr.scrollIntoView({ block: 'center' });
          const inputs = cells
            .flatMap((c) => [...c.querySelectorAll('input')].filter(vis).filter((i) => i.type !== 'checkbox'));
          const inp = inputs[a.k];
          if (!inp) return null;
          const r = inp.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), n: inputs.length };
        }
        return null;
      }, { size, k })
      .catch(() => null);

  const split = (x) => String(x || '').split(/[-~\uff5e]/).map((t) => t.trim()).filter(Boolean);

  for (const [size, v] of Object.entries(chart)) {
    // 先读一行的框数
    const probe = await cellPos(size, 0);
    if (!probe) {
      out.missed.push({ size, why: 'row_not_found' });
      continue;
    }
    await sleep(400);
    const hs = split(v.h);
    const ws = split(v.w);
    let vals;
    if (probe.n >= 4) vals = [hs[0] || '', hs[1] || hs[0] || '', ws[0] || '', ws[1] || ws[0] || ''];
    else vals = [hs.join('-'), ws.join('-')];

    for (let k = 0; k < vals.length; k++) {
      if (!vals[k]) continue;
      const p = await cellPos(size, k);
      if (!p) continue;
      await page.mouse.click(p.x, p.y, { label: 'chart ' + size + ' #' + k }).catch(() => {});
      await sleep(150);
      await page.keyboard.press('Control+a').catch(() => {});
      await page.keyboard.insertText(String(vals[k])).catch(() => {});
      await sleep(200);
    }
    await page.mouse.click(10, 10, { label: 'chart-blur' }).catch(() => {});
    await sleep(250);
    out.filled.push(size);
  }

  // 5) 回读
  const back = await page
    .evaluate(() => {
      const norm = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
      const vis = (e) => !!(e && e.offsetParent);
      const tb = document.querySelector('[data-dsh-chart]');
      if (!tb) return [];
      const got = [];
      for (const tr of [...tb.querySelectorAll('tr')].filter(vis)) {
        const cells = [...tr.querySelectorAll('td,th')];
        if (cells.length < 2) continue;
        const sz = norm(cells[0]);
        if (!/^(XXS|XS|S|M|L|XL|2XL|3XL|4XL|5XL|6XL)$/.test(sz)) continue;
        const vals = cells
          .flatMap((c) => [...c.querySelectorAll('input')].filter(vis).filter((i) => i.type !== 'checkbox').map((i) => String(i.value || '').trim()))
          .filter(Boolean);
        got.push({ size: sz, vals });
      }
      return got;
    })
    .catch(() => []);

  const _final = { ...out, ok: out.missed.length === 0, readback: back };
  try {
  } catch (e) {}
  return _final;
}

export const SIZE_CHART_CN = {
  S: { h: '150-160', w: '35-42.5' },
  M: { h: '155-165', w: '42.5-50' },
  L: { h: '165-175', w: '50-57.5' },
  XL: { h: '170-180', w: '57.5-65' },
  '2XL': { h: '175-185', w: '65-75' },
  '3XL': { h: '175-185', w: '75-82.5' },
};

/** 打开发布页（直接访问 → 列表入口兜底 → 已进表单识别） */
export async function openPublishPage(task, page, { timeoutMs = 60000 } = {}) {
  const readyCheck = async (pg) =>
    pg.evaluate(() => {
      const t = (document.body.innerText || "").replace(/\s+/g, " ");
      return {
        url: location.href,
        hasMain: t.includes("商品主图"),
        hasNext: t.includes("下一步"),
        // 发品页真正的标志：商品标题输入框；只有"商品主图/下一步"字样可能是商家后台别的页面
        hasTitle: !!document.querySelector('input[placeholder*="商品标题"]'),
        hasFile: document.querySelectorAll("input[type=file]").length > 0,
        // 更硬的判据：轮播图分区文案。后台首页/帮助页没有它，误判会被它挡住
        hasCarouselText: t.includes("商品轮播图") || t.includes("上传图片 ("),
        hasSearch: !!document.querySelector('input[placeholder*="关键词搜索分类"]'),
        bodyLen: t.length,
      };
    }).catch(() => ({ url: "", hasMain: false, hasNext: false, hasTitle: false, hasFile: false, hasSearch: false, bodyLen: 0 }));

  await gotoUrl(page, "https://mms.pinduoduo.com/goods/category");
  const readyWait = await waitUntil(async () => {
    const s = await readyCheck(page);
    return (s.hasCarouselText || s.hasSearch || String(s.url || "").includes("goods_add")) ? s : null;
  }, { timeoutMs: 12000, intervalMs: 300, label: "publish-page-ready" });
  let st = readyWait.value || await readyCheck(page);
  if (String(st.url || "").includes("goods_add")) return { task, page, how: "already_on_form", state: st };
  if (st.hasCarouselText || st.hasSearch || st.hasFile && st.hasCarouselText) return { task, page, how: "direct", state: st };

  await gotoUrl(page, LIST_URL);
  await sleep(5000);
  const btn = await page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const vis = (e) => !!(e && e.offsetParent);
    const cands = [...document.querySelectorAll("button, [role=button], a, span, div")]
      .filter((e) => vis(e) && !e.children.length && norm(e.textContent) === "发布新商品")
      .map((e) => {
        e.scrollIntoView({ block: "center" });
        const r = e.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      });
    return cands.sort((a, b) => b.y - a.y || b.x - a.x)[0] || null;
  });
  if (!btn) return { task, page, how: "entry_not_found", state: st };

  await page.mouse.click(btn.x, btn.y, { label: "open publish entry" });
  await sleep(7000);

  const tabs = await task.tabs();
  const hit = tabs.find((t) => /goods\/(category|goods_add)/.test(t.url || ""));
  let target = page;
  if (hit) {
    target = hit.label ? task.page(hit.label) : await task.adopt(hit.page);
    await target.waitForLoadState().catch(() => {});
    await sleep(4000);
  } else {
    await gotoUrl(page, "https://mms.pinduoduo.com/goods/category");
    await sleep(4000);
  }
  st = await readyCheck(target);
  return { task, page: target, how: "list_entry", state: st, tabCount: tabs.length };
}

/** 读表单里的商品分类行 */
export async function readFormCategory(page) {
  return page.evaluate(() => {
    const norm = (x) => (x || "").replace(/\s+/g, " ").trim();
    const t = norm(document.body.innerText);
    const i = t.indexOf("商品分类");
    if (i < 0) return null;
    const tail = t.slice(i + 4);
    const j = tail.indexOf("修改分类");
    return norm(j > 0 && j < 120 ? tail.slice(0, j) : tail.slice(0, 80));
  }).catch(() => null);
}

/** 视频上传（商品视频区）：local upload 按钮 → filechooser；识别「上传错误」并清空重试 */
export async function uploadVideo(page, zoneName, file, { timeoutMs = 420000 } = {}) {
  const ZONE_SCOPE = `((zone) => {
    const norm = (s) => (s || "").replace(/\\s+/g, " ").trim();
    const vis = (e) => !!(e && e.offsetParent);
    const inSidePanel = (el) => {
      let n = el;
      for (let i = 0; i < 12 && n; i++) {
        if (/fix-nav|发布助手|guide|SidePanel|sidePanel/.test(String(n.className || ""))) return true;
        n = n.parentElement;
      }
      return false;
    };
    const labels = [...document.querySelectorAll("*")].filter(
      (e) => vis(e) && !e.children.length && norm(e.textContent) === zone && !inSidePanel(e)
    );
    for (const lab of labels) {
      let node = lab, box = null;
      for (let i = 0; i < 5 && node; i++) {
        node = node.parentElement;
        if (!node) break;
        if (node.querySelector('input[type=file]')) { box = node; break; }
      }
      if (box) return { label: lab, box };
    }
    return null;
  })`;

  const readState = () =>
    page.evaluate(({ zone, scopeSrc }) => {
      const norm = (s) => (s || "").replace(/\\s+/g, " ").trim();
      const vis = (e) => !!(e && e.offsetParent);
      const found = eval(scopeSrc)(zone);
      if (!found) return { found: false };
      const box = found.box;
      const t = norm(box.textContent);
      const imgs = [...box.querySelectorAll("img")].filter(vis).length;
      const hasError = /上传错误|上传失败/.test(t);
      const hasSwap = /更换|重新上传|删除视频/.test(t);
      const placeholder = [...box.querySelectorAll("*")].some((e) => vis(e) && !e.children.length && norm(e.textContent) === "上传视频");
      return { found: true, text: t.slice(0, 140), imgs, hasError, hasSwap, placeholder, done: hasSwap && !hasError };
    }, { zone: zoneName, scopeSrc: ZONE_SCOPE });

  const before = await readState();
  if (!before.found) return { ok: false, reason: "zone_not_found", zone: zoneName };
  if (before.done) return { ok: true, zone: zoneName, already: true, state: before };

  const clickLocalUpload = async () => {
    const upBtn = await page.evaluate(({ zone, scopeSrc }) => {
      const norm = (s) => (s || "").replace(/\\s+/g, " ").trim();
      const vis = (e) => !!(e && e.offsetParent);
      const found = eval(scopeSrc)(zone);
      if (!found) return null;
      const hits = [...found.box.querySelectorAll("*")].filter((e) => vis(e) && !e.children.length && norm(e.textContent) === "本地上传");
      if (!hits.length) return null;
      const el = hits[hits.length - 1];
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }, { zone: zoneName, scopeSrc: ZONE_SCOPE }).catch(() => null);
    if (!upBtn) return false;
    try {
      const cp = page.waitForFileChooser({ timeout: 10000 });
      await page.mouse.click(upBtn.x, upBtn.y, { label: "video local upload" });
      const ch = await cp;
      await ch.setFiles([file]);
      return true;
    } catch (e) {
      return false;
    }
  };

  let how = "local_upload_button";
  if (!(await clickLocalUpload())) {
    how = "setInputFiles";
    const sel = await page.evaluate(({ zone, scopeSrc }) => {
      const found = eval(scopeSrc)(zone);
      if (!found) return null;
      const f = [...found.box.querySelectorAll('input[type=file]')].find((x) => /video/i.test(x.accept || ""));
      if (!f) return null;
      const mk2 = "vid-" + Date.now();
      f.setAttribute("data-ego", mk2);
      return 'css:input[data-ego="' + mk2 + '"]';
    }, { zone: zoneName, scopeSrc: ZONE_SCOPE });
    if (sel) await page.setInputFiles(sel, [file]).catch(() => {});
  }

  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    await sleep(2500);
    last = await readState();
    if (last.hasError) return { ok: false, skipped: true, zone: zoneName, reason: "platform_error", state: last };
    if (last.done) return { ok: true, zone: zoneName, file: String(file).split("/").pop(), how, state: last };
  }
  return { ok: false, skipped: true, zone: zoneName, reason: "timeout", how, state: last };
}

/** 清空视频区（含错误态） */
export async function clearVideoZone(page, zoneName = "商品视频", { max = 6 } = {}) {
  let removed = 0;
  for (let i = 0; i < max; i++) {
    const st = await page.evaluate((zone) => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const vis = (e) => !!(e && e.offsetParent);
      const inSide = (el) => {
        let n = el;
        for (let k = 0; k < 12 && n; k++) {
          if (/fix-nav|发布助手|guide/.test(String(n.className || ""))) return true;
          n = n.parentElement;
        }
        return false;
      };
      const labs = [...document.querySelectorAll("*")].filter((e) => vis(e) && !e.children.length && norm(e.textContent) === zone && !inSide(e));
      for (const lab of labs) {
        let node = lab, box = null;
        for (let k = 0; k < 6 && node; k++) {
          node = node.parentElement;
          if (!node) break;
          if (node.querySelector('input[type=file]')) { box = node; break; }
        }
        if (!box) continue;
        const t = norm(box.textContent);
        const d = [...box.querySelectorAll("*")].find((e) => /delete|close/i.test(String(e.className || "")) && (e.offsetParent || e.getBoundingClientRect().width > 0));
        if (!d) return { hasSwap: /更换|重新上传/.test(t), pos: null };
        d.scrollIntoView({ block: "center" });
        const r = d.getBoundingClientRect();
        return { hasSwap: /更换|重新上传/.test(t), pos: { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } };
      }
      return { hasSwap: false, pos: null };
    }, zoneName).catch(() => ({ hasSwap: false, pos: null }));
    if (!st.hasSwap) break;
    if (!st.pos) break;
    await page.mouse.click(st.pos.x, st.pos.y, { label: "delete video" });
    await sleep(2000);
    await page.evaluate(() => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const btns = [...document.querySelectorAll("button, [role=button]")].filter((b) => b.offsetParent && /确定|删除|确认/.test(norm(b.innerText)));
      if (btns.length) btns[btns.length - 1].click();
    }).catch(() => {});
    await sleep(1500);
    removed++;
  }
  return { removed };
}

/** 白底图上传（空态直接 input；已有图则走「更换→图片空间」） */
export async function uploadWhiteBg(page, file, { timeoutMs = 180000 } = {}) {
  const SCOPESRC = `(() => {
    const norm = (s) => (s || "").replace(/\\s+/g, " ").trim();
    const vis = (e) => !!(e && e.offsetParent);
    const w = [...document.querySelectorAll(".goods-basic-materials-wrapper-v2")].find(vis);
    if (w) return w;
    const lab = [...document.querySelectorAll("*")].find((e) => vis(e) && !e.children.length && norm(e.textContent) === "白底图");
    if (!lab) return null;
    let n = lab;
    for (let i = 0; i < 5 && n; i++) {
      n = n.parentElement;
      if (!n) break;
      if (/goods-basic-materials-wrapper|activity-materials-pic/.test(String(n.className || ""))) return n;
    }
    return null;
  })()`;

  const readCell = () =>
    page.evaluate((js) => {
      const norm = (s) => (s || "").replace(/\\s+/g, " ").trim();
      const vis = (e) => !!(e && e.offsetParent);
      const w = eval(js);
      if (!w) return { found: false };
      const placeholder = [...w.querySelectorAll("*")].some((e) => vis(e) && !e.children.length && norm(e.textContent) === "上传图片");
      const has = !!(w.querySelector("img") || w.querySelector('[style*="background-image"]'));
      return { found: true, hasThumb: has && !placeholder, placeholder, hasInput: !!w.querySelector('input[type=file]') };
    }, SCOPESRC);

  const before = await readCell();
  if (!before.found) return { ok: false, reason: "cell_not_found" };
  if (before.hasThumb) return { ok: true, already: true, state: before };

  if (before.hasInput) {
    const mk2 = "wb-" + Date.now();
    const sel = await page.evaluate(({ js, mm }) => {
      const w = eval(js);
      if (!w) return null;
      const f = [...w.querySelectorAll('input[type=file]')].find((x) => /image/i.test(x.accept || "")) || w.querySelector("input[type=file]");
      if (!f) return null;
      f.setAttribute("data-ego", mm);
      return 'css:input[data-ego="' + mm + '"]';
    }, { js: SCOPESRC, mm: mk2 });
    if (sel) {
      await page.setInputFiles(sel, [file]).catch(() => {});
      const dl = Date.now() + 45000;
      while (Date.now() < dl) {
        await sleep(500);
        const st = await readCell();
        if (st.hasThumb) return { ok: true, how: "direct_input", state: st };
      }
    }
  }
  return { ok: false, reason: "white_bg_not_applied", state: await readCell() };
}

/** 连店：接管 ego space（若归用户所有则 takeOver），返回 {task, page} */
export async function connectShop(spaceId, { allowTakeOver = true } = {}) {
  let task;
  try {
    task = await claimTaskSpace(spaceId);
  } catch (e) {
    // ownership=user 的 space 不能直接 claim：默认 takeOver；allowTakeOver=false 时**不抢**，直接报给用户
    if (!allowTakeOver) {
      throw new Error(
        "space_in_use_by_user(请点浏览器右下角『交还给 Agent』，或换一个空闲 spaceId)： " +
          String((e && e.message) || e).slice(0, 100),
      );
    }
    task = await takeOverTaskSpace(spaceId);
  }
  const tabs = await task.tabs();
  const active = tabs.find((t) => t.active) || tabs[0];
  if (!active) throw new Error("no_tab_in_space_" + spaceId);
  const page = active.label ? task.page(active.label) : await task.adopt(active.page);
  return { task, page };
}

/** 关掉遮挡弹窗（AI 制图 / 引导 / 公告）—— ego 实测它会吞点击 */
export async function dismissOverlays(page) {
  const closed = [];
  for (let round = 0; round < 4; round++) {
    const r = await page.evaluate(() => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const labels = ["稍后再说", "以后再说", "我知道了", "跳过", "暂不需要", "关闭"];
      const hits = [...document.querySelectorAll("button, [role=button], span, div, a")].filter(
        (el) => el.offsetParent && !el.children.length && labels.includes(norm(el.textContent))
      );
      if (!hits.length) return null;
      const el = hits[hits.length - 1];
      const t = norm(el.textContent);
      el.click();
      return t;
    }).catch(() => null);
    if (!r) break;
    closed.push(r);
    await sleep(600);
  }
  return { closed };
}

// ─────────────────────────── ⓪a 数据预检 / 规格收尾 / 必填属性探测（插件同实现）───────────────────────────

/**
 * 上架数据预检（**照抄插件 validateListingPayload**）：在动浏览器之前就把坏数据拦下来。
 * blocking = 直接停；warnings = 记日志继续。
 */
export async function validateListingPayload(P, D = {}, { checkFiles = true } = {}) {
  const warnings = [];
  const blocking = [];
  const skus = P.skus || [];
  const title = String(P.title || "");
  const han = (title.match(/[\u4e00-\u9fff]/g) || []).length;
  if (!title) blocking.push("no_title");
  else if (han > 30) blocking.push("title_han_over_30:" + han);

  if (!skus.length) blocking.push("sku_count_zero");

  const singles = skus.map((x) => Number(x.single_price)).filter((n) => !Number.isNaN(n));
  const maxSingle = singles.length ? Math.max(...singles) : 0;
  const ref = Number(P.ref_price);
  if (!(ref > 0)) blocking.push("missing_ref_price");
  else if (maxSingle && !(ref > maxSingle)) blocking.push("ref_price_not_greater:max_single=" + maxSingle);

  const emptyCodes = skus.filter((x) => !String(x.code || "").trim()).length;
  if (emptyCodes) blocking.push("empty_codes:" + emptyCodes);

  if (checkFiles) {
    let fs = null;
    try { fs = await import("node:fs"); } catch (e) { fs = null; }
    if (fs) {
      const missPrev = skus.map((x) => String(x.preview || "").trim()).filter(Boolean).filter((pp) => !fs.existsSync(pp));
      if (missPrev.length) blocking.push("preview_missing:" + missPrev.length + ":" + missPrev[0]);
      const mainMiss = (D.main_images || []).filter((pp) => !fs.existsSync(pp));
      if (mainMiss.length) blocking.push("main_image_missing:" + mainMiss.length + ":" + mainMiss[0]);
      const detMiss = (D.detail_images || []).filter((pp) => !fs.existsSync(pp));
      if (detMiss.length) warnings.push("detail_image_missing:" + detMiss.length);
    } else {
      warnings.push("fs_unavailable_skip_file_check");
    }
  }

  const dims = P.dimensions || [];
  if (dims.length) {
    const combos = new Set(skus.map((x) => dims.map((d) => String(x[d] ?? "")).join("|")));
    if (combos.size !== skus.length) warnings.push("duplicate_dimension_combos:" + (skus.length - combos.size));
  }

  return { ok: blocking.length === 0, warnings, blocking };
}

/** 规格值收尾（**照抄插件 commitSpecTail**）：失焦 + 点「商品标题」这类中性文本，确保最后一个值被提交 */
export async function commitSpecTail(page) {
  await page.evaluate(() => {
    const a = document.activeElement;
    if (a && typeof a.blur === "function") a.blur();
  }).catch(() => {});
  const pos = await page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const el = [...document.querySelectorAll("*")].find(
      (e) => e.offsetParent && !e.children.length && /商品标题/.test(norm(e.textContent))
    );
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + 2), y: Math.round(r.y + 2) };
  }).catch(() => null);
  if (pos) await page.mouse.click(pos.x, pos.y, { label: "neutral blur" }).catch(() => {});
  await sleep(800);
  return { ok: true };
}

/** 必填属性探测（**照抄插件 probeRequiredAttributes**）：找出标「重要」但为空的下拉 */
export async function probeRequiredAttributes(page) {
  return page.evaluate(() => {
    const NOISE = [/填写率/i, /%\s*$/, /^%/, /点击反馈/, /没有合适属性/, /请准确填写属性/, /利于商品在搜索/, /错误填写可能/, /品牌请输入/, /未找到需要的品牌/, /^重要$/, /^$/];
    const norm = (x) => (x || "").replace(/\s+/g, " ").trim();
    const isNoise = (x) => NOISE.some((re) => re.test(x));
    const required = [];
    const missing = [];
    const labels = [...document.querySelectorAll("*")].filter((el) => {
      if (!el.offsetParent || el.children.length > 2) return false;
      const t = norm(el.textContent);
      if (!t || t.length > 24) return false;
      if (isNoise(t)) return false;
      return /[\u4e00-\u9fff]/.test(t);
    });
    for (const node of labels) {
      const labelText = norm(node.textContent);
      if (isNoise(labelText)) continue;
      let row = node;
      for (let i = 0; i < 6 && row; i++) {
        row = row.parentElement;
        if (!row) break;
        const rowText = norm(row.innerText).slice(0, 80);
        if (isNoise(rowText)) break;
        const inp = row.querySelector('input[placeholder="请选择"], input[placeholder*="请选择"]');
        if (!inp || !inp.offsetParent || inp.type === "file") continue;
        const fieldIsImportant = /^重要/.test(labelText) || new RegExp("重要" + labelText.replace(/重要/, "")).test(rowText.slice(0, 40)) || /重要/.test(rowText.slice(0, 30));
        if (!fieldIsImportant) break;
        const name = labelText.replace(/^重要\s*/, "").replace(/请选择.*/, "").trim();
        if (!name || isNoise(name) || name.length > 12) break;
        const empty = !inp.value || inp.value === "请选择";
        required.push({ label: name, value: inp.value || "" });
        if (empty) missing.push({ label: name, row: rowText.slice(0, 60) });
        break;
      }
    }
    return { requiredCount: required.length, required, missing };
  }).catch(() => ({ requiredCount: 0, required: [], missing: [] }));
}

// ─────────────────────────── ⓪ 查重 / 规格值预检 / 矩阵自愈 / 详情删残留 ───────────────────────────

export const LIST_URL = "https://mms.pinduoduo.com/goods/goods_list";

/**
 * 规格值预检（插件 validateSpecValues）：40 字上限 + 非法字符（× ✕ → 等会让平台报「数据错误，请刷新页面」并把矩阵建成 0 行）
 * @returns {{ok:boolean, bad:Array<{dim:string,value:string,problems:string[]}>}}
 */
export function validateSpecValues(dimNames, dimValues) {
  const OK = /[\u4e00-\u9fa5A-Za-z0-9 #:%()'+*/.\-（）【】]/;
  const bad = [];
  (dimValues || []).forEach((vals, di) => {
    (vals || []).forEach((v) => {
      const str = String(v == null ? "" : v);
      const problems = [];
      if (str.length > 40) problems.push(`超过40字(${str.length})`);
      const illegal = [...new Set([...str].filter((ch) => !OK.test(ch)))];
      if (illegal.length) problems.push("含非法字符:" + illegal.join(" "));
      if (problems.length) bad.push({ dim: (dimNames && dimNames[di]) || `dim${di}`, value: str, problems });
    });
  });
  return { ok: bad.length === 0, bad };
}

/** 查重（插件 checkDuplicate）：商品列表搜索标题 → 标题命中再比编码 */
export async function checkDuplicate(page, title, skus = []) {
  try {
    await gotoUrl(page, LIST_URL);
    await page.waitForLoadState().catch(() => {});
    await sleep(3500);
    const box = await page.evaluate(() => {
      const el = [...document.querySelectorAll("input")].find(
        (i) => i.offsetParent && /商品名称|商品标题/.test(i.placeholder || "")
      );
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    if (!box) return "search_failed";
    await page.mouse.click(box.x, box.y, { label: "focus goods search" });
    await sleep(200);
    await page.keyboard.press("Control+a").catch(() => {});
    await page.keyboard.press("Backspace").catch(() => {});
    await page.keyboard.insertText(String(title));
    await page.keyboard.press("Enter");
    await sleep(3500);

    const bodyHasTitle = await page.evaluate((t) => (document.body.innerText || "").includes(t), String(title));
    if (!bodyHasTitle) return "not_found";

    const codes = [...new Set(skus.map((x) => String(x.code || "").trim()).filter(Boolean))];
    const pageText = await page.evaluate(() => document.body.innerText || "");
    const codeHits = codes.filter((c) => pageText.includes(c));
    if (codes.length && codeHits.length === codes.length) return "exact_duplicate";
    if (codes.length && codeHits.length > 0) return "same_title_different_sku";
    return codes.length ? "same_title_different_sku" : "exact_duplicate";
  } catch (e) {
    return "search_failed";
  }
}

/** 矩阵自愈（插件 repairSpecMatrix）：跨窗口数组合 → 找出「真凶维度值」→ 删值重提交 */
export async function repairSpecMatrix(page, dimNames, dimValues, { maxRound = 3 } = {}) {
  const D0 = (dimValues[0] || []).map(String);
  const D1 = (dimValues[1] || []).map(String);
  const expect = D0.length * D1.length;
  const logArr = [];
  const badAll = [];
  for (let round = 1; round <= maxRound; round++) {
    const keysArr = (await countMatrixKeys(page, dimNames, dimValues)).keys || [];
    const keys = new Set(keysArr);
    if (keys.size === expect) return { ok: true, expected: expect, count: keys.size, rounds: round, bad: [...new Set(badAll)], log: logArr };
    const short0 = D0.filter((v) => D1.filter((w) => keys.has(v + "|" + w)).length < D1.length);
    const short1 = D1.filter((v) => D0.filter((w) => keys.has(w + "|" + v)).length < D0.length);
    const culprits = [];
    if (short0.length && short0.length < D0.length) culprits.push([0, short0]);
    if (short1.length && short1.length < D1.length) culprits.push([1, short1]);
    logArr.push({ round, count: keys.size, short0, short1, repaired: culprits.map(([g, l]) => `${dimNames[g]} x${l.length}`) });
    if (!culprits.length) break;
    for (const [gi, list] of culprits) {
      for (const v of list) {
        badAll.push(`${dimNames[gi]}:${v}`);
        await removeSpecValue(page, gi + 1, v);
        await sleep(900);
        await robustCommitSpecValue(page, gi + 1, v);
        await sleep(1000);
      }
    }
  }
  const keysArr = (await countMatrixKeys(page, dimNames, dimValues)).keys || [];
  return { ok: keysArr.length === expect, expected: expect, count: keysArr.length, rounds: maxRound, bad: [...new Set(badAll)], log: logArr };
}

/** 详情区删残留（插件 ⑨b 的下半段）：多出来的图逐张 hover→点删除，直到等于期望 */
export async function cleanExtraDetails(page, expectCount, { max = 40 } = {}) {
  let removed = 0;
  for (let i = 0; i < max; i++) {
    const z = await readDetailZone(page);
    if (!z || z.containers <= expectCount) break;
    const pos = await page.evaluate(() => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      let root = null;
      for (const e of [...document.querySelectorAll("div,section")]) {
        if (!e.offsetParent) continue;
        const t = e.textContent || "";
        if (/快捷编辑/.test(t) && /已上传\s*\d+\s*\/\s*50/.test(t) && t.length < 9000) { root = e; break; }
      }
      if (!root) return null;
      const nodes = [...root.querySelectorAll("[class*=ImageWithRemark_v2_imageContainer]")];
      const n = nodes[nodes.length - 1];
      if (!n) return null;
      n.scrollIntoView({ block: "center" });
      const r = n.getBoundingClientRect();
      return { cx: Math.round(r.x + r.width / 2), cy: Math.round(r.y + r.height / 2) };
    });
    if (!pos) break;
    await page.mouse.move(pos.cx, pos.cy, { label: "hover detail thumb" });
    await sleep(650);
    const del = await page.evaluate(() => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      let root = null;
      for (const e of [...document.querySelectorAll("div,section")]) {
        if (!e.offsetParent) continue;
        const t = e.textContent || "";
        if (/快捷编辑/.test(t) && /已上传\s*\d+\s*\/\s*50/.test(t) && t.length < 9000) { root = e; break; }
      }
      if (!root) return null;
      const nodes = [...root.querySelectorAll("[class*=ImageWithRemark_v2_imageContainer]")];
      const n = nodes[nodes.length - 1];
      if (!n) return null;
      const c = [...n.querySelectorAll("*")].filter((e) => /delete|close/i.test(String(e.className || ""))).pop();
      if (!c) return null;
      const r = c.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    if (!del) break;
    await page.mouse.click(del.x, del.y, { label: "delete extra detail" });
    await sleep(1500);
    // 关掉可能的确认/提示
    const ok = await page.evaluate(() => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const btns = [...document.querySelectorAll("button, [role=button]")].filter((b) => b.offsetParent && /确定|知道了/.test(norm(b.innerText)));
      if (!btns.length) return null;
      const r = btns[btns.length - 1].getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    if (ok) { await page.mouse.click(ok.x, ok.y, { label: "ok" }); await sleep(1200); }
    removed++;
  }
  const fin = await readDetailZone(page);
  return { removed, state: fin };
}

/** 读当前已展开下拉里的可选项（**照抄插件 readDropdownOptions**）：属性填不上时回报候选，便于人工判断 */
export async function readDropdownOptions(page) {
  return page
    .evaluate(() => {
      const norm = (x) => (x || '').replace(/\s+/g, ' ').trim();
      const vis = (e) => !!(e && e.offsetParent);
      // ★★ P1-11（问题报告 2026-12-08）：**只在浮层容器里取**，不能全局采集
      //   实测：「商品名称」失败时的 options 里混进了
      //   「普通商品/非二手/非定制/非预售/新疆西藏收费默认模板/祁讯」
      //   —— 那是商品类型/二手/预售/运费模板/品牌下拉的文案
      const PANEL_SEL =
        '[class*="dropdownPanel"], [class*="DropdownPanel"], [class*="popover"], [class*="Popover"], [class*="popper"], [class*="Popper"], [class*="cIL_item"]';
      const panels = [...document.querySelectorAll(PANEL_SEL)].filter(vis);
      let scope = null;
      let best = 0;
      for (const p of panels) {
        const n = p.querySelectorAll('li, [class*="option"], [class*="Option"], [role="option"]').length;
        if (n > best) {
          best = n;
          scope = p;
        }
      }
      const collect = (root) => {
        const out = [];
        (root || document).querySelectorAll('li, [class*=option], [class*=Option], [role=option]').forEach((e) => {
          if (!vis(e)) return;
          const t = norm(e.textContent);
          if (t && t.length < 24) out.push(t);
        });
        return out;
      };
      const inPanel = scope ? collect(scope) : [];
      if (inPanel.length) return { options: [...new Set(inPanel)].slice(0, 60), scoped: true };
      // 没找到浮层 → 回退全局，但标 scoped:false，调用方能看出可能不准
      return { options: [...new Set(collect(document))].slice(0, 60), scoped: false };
    })
    .catch(() => ({ options: [], scoped: false }));
}

/**
 * 点「添加规格类型」（**插件 clickAddSpecType 同义**）：
 *  · 文本须以「添加规格类型」开头，排除 AI/智能生成
 *  · **优先点 button 元素**（内层 span 点了不生效），点完轮询等新的「规格类型N」输入出现
 */
export async function clickAddSpecType(page, { expectN = null, timeoutMs = 12000 } = {}) {
  const before = await page.evaluate(() => document.querySelectorAll('input[placeholder="规格类型1"], input[placeholder="规格类型2"]').length);
  const pos = await page.evaluate(() => {
    const norm = (x) => (x || "").replace(/\s+/g, " ").trim();
    const vis = (e) => !!(e && e.offsetParent);
    const okText = (e) => /^添加规格类型/.test(norm(e.textContent)) && !/AI|智能生成/.test(norm(e.textContent)) && norm(e.textContent).length < 30;
    // ① 先找 button
    const btns = [...document.querySelectorAll("button, [role=button]")].filter((e) => vis(e) && okText(e));
    const btnsLeaf = btns.map((b) => b).sort((a, b2) => a.getBoundingClientRect().width - b2.getBoundingClientRect().width);
    let el = null;
    if (btnsLeaf.length) el = btnsLeaf[0];
    else {
      const any = [...document.querySelectorAll("span, div, a")].filter((e) => vis(e) && okText(e));
      el = any.length ? any[0] : null;
    }
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), tag: el.tagName, text: norm(el.textContent) };
  }).catch(() => null);
  if (!pos) return { ok: false, reason: "add_button_not_found" };

  await page.mouse.click(pos.x, pos.y, { label: "add spec type" });
  // 轮询：新的类型行是否出现（或者计数增加）
  const deadline = Date.now() + timeoutMs;
  let after = before;
  while (Date.now() < deadline) {
    await sleep(900);
    after = await page.evaluate(() => document.querySelectorAll('input[placeholder="规格类型1"], input[placeholder="规格类型2"]').length);
    if (after > before) return { ok: true, tag: pos.tag, text: pos.text, before, after };
    if (expectN && after >= expectN) return { ok: true, tag: pos.tag, text: pos.text, before, after };
  }
  return { ok: false, reason: "no_new_type_row", tag: pos.tag, text: pos.text, before, after };
}

// ─────────────────────────── ⑥ 规格表 ───────────────────────────

/** 读规格分组：返回 {type1,type2,groups:[[...],[...]], rows} */
export async function readSpecGroups(page, dimNames) {
  // ★★ R1（回归 2026-12-05）：2 维时 type2 的值可能尚未回读 → 只剩 type1
  //   →「自定义颜色」被判成非规格值 → 第 2 组为空 → 行数不对
  //   → **传入的 dimNames 优先**，页面回读只作兜底
  return page.evaluate((wantDims) => {
    // ★★ L2 正解（审阅者 2026-12-05 修复说明）：规格值输入框 = **当前规格类型名**对应的那个输入框
    //   自定义颜色 → 颜色 ∈ 类型名 → 是✅   自定义净含量 → 净含量 ∉ 类型名 → 否✅
    //   不再维护黑名单（黑名单会把「自定义颜色」也排除，导致颜色填不进去）
    const isTypeInput = (i) => i.placeholder === "规格类型1" || i.placeholder === "规格类型2";
    const allInputs = [...document.querySelectorAll("input")].filter((i) => i.offsetParent);
    const t1 = allInputs.find((e) => e.placeholder === "规格类型1");
    const t2 = allInputs.find((e) => e.placeholder === "规格类型2");
    const _pageNames = [(t1 && t1.value) || "", (t2 && t2.value) || ""].map((x) => String(x || "").trim()).filter(Boolean);
    const typeNames = Array.isArray(wantDims) && wantDims.length ? wantDims.map((x) => String(x || "").trim()).filter(Boolean) : _pageNames;
    const isValueInput = (i) => {
      const ph = String(i.placeholder || "").trim();
      if (ph === "请输入规格值" || ph === "请输入规格名称") return true;
      if (!ph.startsWith("自定义")) return false;
      return typeNames.includes(ph.slice(3));
    };
    const all = allInputs.filter((i) => isTypeInput(i) || isValueInput(i));
    const t2i = t2 ? all.indexOf(t2) : -1;
    const chips = all.filter(isValueInput);
    const g1 = [];
    const g2 = [];
    for (const c of chips) {
      if (!c.offsetParent) continue;
      const idx = all.indexOf(c);
      const v = (c.value || "").trim();
      if (!v) continue;
      (t2i >= 0 && idx > t2i ? g2 : g1).push(v);
    }
    return {
      type1: t1 ? t1.value : null,
      type2: t2 ? t2.value : null,
      typeNames,
      groups: [g1, g2],
      rows: [...document.querySelectorAll("tbody tr")].filter((tr) => !tr.closest("[data-dsh-chart]")).filter((t) => t.offsetParent).length,
    };
  }, Array.isArray(dimNames) ? dimNames : null);
}

/** 删除一个规格值（chip 即 input.value；Ctrl+A / Backspace / Tab） */
export async function removeSpecValue(page, group, value) {
  const ci = await page.evaluate(
    ({ g, val }) => {
      const all = [
        ...document.querySelectorAll(
          'input[placeholder="规格类型1"], input[placeholder="规格类型2"], input[placeholder="请输入规格名称"]'
        ),
      ];
      const t2 = all.find((e) => e.placeholder === "规格类型2");
      const t2i = t2 ? all.indexOf(t2) : -1;
      // ★ L2：同一判据（按当前规格类型名认领）
      const t1 = all.find((e) => e.placeholder === "规格类型1");
      const typeNames2 = [(t1 && t1.value) || "", (t2 && t2.value) || ""].map((x) => String(x || "").trim()).filter(Boolean);
      const isValueInput = (i) => {
        const ph = String(i.placeholder || "").trim();
        if (ph === "请输入规格值" || ph === "请输入规格名称") return true;
        if (!ph.startsWith("自定义")) return false;
        return typeNames2.includes(ph.slice(3));
      };
      const chips = all.filter(isValueInput);
      const pool = chips
        .map((c) => ({ ci: chips.indexOf(c), c }))
        .filter(({ c }) => c.offsetParent && (g === 2 ? t2i >= 0 && all.indexOf(c) > t2i : t2i < 0 || all.indexOf(c) < t2i));
      const hit = pool.find(({ c }) => (c.value || "").trim() === String(val).trim());
      return hit ? hit.ci : -1;
    },
    { g: group, val: value }
  );
  if (ci < 0) return { ok: false, reason: "not_found" };
  await page.click(`css:input[placeholder="请输入规格名称"] >> nth=${ci}`).catch(async () => {
    await page.evaluate((i) => {
      const c = document.querySelectorAll('input[placeholder="请输入规格名称"]')[i];
      if (c) { c.scrollIntoView({ block: "center" }); c.click(); c.focus(); }
    }, ci);
  });
  await sleep(200);
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  await sleep(150);
  await page.keyboard.press("Tab");
  await sleep(650);
  return { ok: true };
}

/** 提交一个规格值（点空槽 → insertText → Tab；与插件 robustCommitSpecValue 同法） */
export async function robustCommitSpecValue(page, group, value) {
  // ★★ 方案 1（审阅者 2026-12-05）：简单直填 + **group 过滤**
  //   根因：通用 placeholder（「请输入规格名称」）时，所有值框同名 → group2 会命中 group1 的框
  //   （实测：手机壳的「大号」写进了「颜色」列）
  //   正解：按「规格类型1/2 的**相对位置**」划分组，只在本组内找空框
  {
    const simple = await page
      .evaluate(({ g }) => {
        const norm = (x) => String(x || '').trim();
        const vis = (e) => !!(e && e.offsetParent);
        const all = [...document.querySelectorAll('input')];
        const t1 = all.find((e) => e.placeholder === '\u89c4\u683c\u7c7b\u578b1');
        const t2 = all.find((e) => e.placeholder === '\u89c4\u683c\u7c7b\u578b2');
        const t2i = t2 ? all.indexOf(t2) : -1;
        const t1i = t1 ? all.indexOf(t1) : -1;
        // 本组范围：group2 = (t2i, ∞)；group1 = [t1i, t2i)
        const inGroup = (e) => {
          const i = all.indexOf(e);
          if (i < 0) return false;
          if (g === 2) return t2i >= 0 && i > t2i;
          return t2i < 0 ? i > t1i : i > t1i && i < t2i;
        };
        const typeNames = [(t1 && t1.value) || '', (t2 && t2.value) || ''].map((x) => String(x || '').trim()).filter(Boolean);
        const isValueInput = (e) => {
          const ph = norm(e.placeholder);
          if (ph === '\u8bf7\u8f93\u5165\u89c4\u683c\u540d\u79f0' || ph === '\u8bf7\u8f93\u5165\u89c4格值') return true;
          if (!ph.startsWith('\u81ea定义')) return false;
          return typeNames.includes(ph.slice(3));
        };
        const cands = all.filter((e) => vis(e) && isValueInput(e) && inGroup(e));
        const empty = cands.find((e) => !norm(e.value));
        const target = empty || cands[cands.length - 1] || null;
        if (!target) {
          return { ok: false, where: 'no_slot_in_group', g, t2i, t1i, typeNames, cands: cands.length };
        }
        target.scrollIntoView({ block: 'center' });
        const r = target.getBoundingClientRect();
        return { ok: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), ph: norm(target.placeholder), cur: norm(target.value), idx: all.indexOf(target), t2i };
      }, { g: group })
      .catch((e) => ({ ok: false, where: 'throw', err: String(e && e.message) }));

    if (simple && simple.ok) {
      await page.mouse.click(simple.x, simple.y, { label: 'spec-simple-g' + group }).catch(() => {});
      await sleep(180);
      if (simple.cur) {
        await page.keyboard.press('Control+a').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await sleep(100);
      }
      await page.keyboard.insertText(String(value)).catch(() => {});
      await sleep(150);
      await page.keyboard.press('Enter').catch(() => {});
      await sleep(500);
      const back = await page
        .evaluate((a) => {
          const norm = (x) => String(x || '').trim();
          const all = [...document.querySelectorAll('input')];
          const el = all[a.idx];
          return el ? norm(el.value) : null;
        }, { idx: simple.idx })
        .catch(() => null);
      if (back && back.includes(String(value))) return { ok: true, how: 'simple_g' + group, ph: simple.ph, value: back };
      return { ok: false, reason: 'simple_no_land', ph: simple.ph, back };
    }
    console.log('[\u4e0a\u67b6] \u2465 \u7b80\u5355\u76f4\u586b(g' + group + ')\u5931\u8d25 =', JSON.stringify(simple || {}).slice(0, 200));
  }


  const ci = await page.evaluate((g) => {
    // 规格类型 + 规格值输入（不同类目 placeholder 不同：背景墙贴=「请输入规格名称」，地毯=「自定义颜色/自定义尺寸」）
    const isTypeInput = (i) => i.placeholder === "规格类型1" || i.placeholder === "规格类型2";
    const isValueInput = (i) => {
      const ph = i.placeholder || "";
      // ★ L2（上架层报告 2026-12-05）：排除**自带区的自定义框**（自定义净含量/包装规格/厚度…）
  //   否则颜色值会被写进「自定义净含量」→ 平台弹「必须是数字」、SKU 表 0 行
  const _BUILTIN_SELF = /^(\u81ea\u5b9a\u4e49\u51c0\u542b\u91cf|\u81ea\u5b9a\u4e49\u5305\u88c5\u89c4\u683c|\u81ea\u5b9a\u4e49\u539a\u5ea6|\u81ea\u5b9a\u4e49\u539a\u5ea6\u6392\u5e8f|\u81ea\u5b9a\u4e49\u514b\u91cd|\u81ea\u5b9a\u4e49\u91cd\u91cf|\u81ea\u5b9a\u4e49\u5c3a\u7801|\u81ea\u5b9a\u4e49\u989c\u8272|\u81ea\u5b9a\u4e49\u5143)/;
  return ph === "请输入规格名称" || ph === "请输入规格值" || (ph.startsWith("自定义") && !_BUILTIN_SELF.test(ph));
    };
    const all = [...document.querySelectorAll("input")].filter((i) => i.offsetParent && (isTypeInput(i) || isValueInput(i)));
    const t2 = all.find((e) => e.placeholder === "规格类型2");
    const t2i = t2 ? all.indexOf(t2) : -1;
    const chips = all.filter(isValueInput);
    const pool = chips
      .map((c) => ({ ci: chips.indexOf(c), c }))
      .filter(({ c }) => c.offsetParent && (g === 2 ? t2i >= 0 && all.indexOf(c) > t2i : t2i < 0 || all.indexOf(c) < t2i));
    if (!pool.length) return -1;
    const empty = pool.find(({ c }) => !c.value);
    return (empty || pool[pool.length - 1]).ci;
  }, group);
  if (ci < 0) return { ok: false, reason: "no_slot" };

  const pos = await page.evaluate((i) => {
    const isValueInput = (e) => {
      const ph = String(e.placeholder || '').trim();
      if (ph === '请输入规格值' || ph === '请输入规格名称') return true;
      if (!ph.startsWith('自定义')) return false;
      const _tn1 = [...document.querySelectorAll('input')].find((x) => x.placeholder === '规格类型1');
      const _tn2 = [...document.querySelectorAll('input')].find((x) => x.placeholder === '规格类型2');
      const _TYPE_NAMES = [(_tn1 && _tn1.value) || '', (_tn2 && _tn2.value) || ''].map((x) => String(x || '').trim()).filter(Boolean);
      return _TYPE_NAMES.includes(ph.slice(3));
    };
    const chips = [...document.querySelectorAll("input")].filter((e) => e.offsetParent && isValueInput(e));
    const c = chips[i];
    if (!c) return null;
    c.scrollIntoView({ block: "center" });
    const r = c.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, ci);
  if (!pos) return { ok: false, reason: "no_pos" };
  await page.mouse.click(pos.x, pos.y, { label: "spec slot" });
  await sleep(150);
  const cur = await page.evaluate((i) => {
    const isValueInput = (e) => {
      const ph = String(e.placeholder || '').trim();
      if (ph === '请输入规格值' || ph === '请输入规格名称') return true;
      if (!ph.startsWith('自定义')) return false;
      const _tn1 = [...document.querySelectorAll('input')].find((x) => x.placeholder === '规格类型1');
      const _tn2 = [...document.querySelectorAll('input')].find((x) => x.placeholder === '规格类型2');
      const _TYPE_NAMES = [(_tn1 && _tn1.value) || '', (_tn2 && _tn2.value) || ''].map((x) => String(x || '').trim()).filter(Boolean);
      return _TYPE_NAMES.includes(ph.slice(3));
    };
    const chips = [...document.querySelectorAll("input")].filter((e) => e.offsetParent && isValueInput(e));
    return (chips[i] || {}).value || "";
  }, ci);
  if (cur) {
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Backspace");
    await sleep(120);
  }
  await page.keyboard.insertText(String(value));
  await sleep(120);
  // 提交：先 Enter（部分类目回车即落值并自动新增空槽），再**检测式**等待落值（出现即继续，不再固定等）
  await page.keyboard.press("Enter");
  const landed = await page.evaluate((v) => {
    const isValueInput = (e) => {
      const ph = String(e.placeholder || '').trim();
      if (ph === '请输入规格值' || ph === '请输入规格名称') return true;
      if (!ph.startsWith('自定义')) return false;
      const _tn1 = [...document.querySelectorAll('input')].find((x) => x.placeholder === '规格类型1');
      const _tn2 = [...document.querySelectorAll('input')].find((x) => x.placeholder === '规格类型2');
      const _TYPE_NAMES = [(_tn1 && _tn1.value) || '', (_tn2 && _tn2.value) || ''].map((x) => String(x || '').trim()).filter(Boolean);
      return _TYPE_NAMES.includes(ph.slice(3));
    };
    return [...document.querySelectorAll("input")].some((e) => e.offsetParent && isValueInput(e) && (e.value || "").trim() === v);
  }, String(value));
  // 检测式等待：最多 12 次 × 150ms，出现就立刻进入下一张
  if (!landed) await sleep(150);
  if (!landed) {
    await page.keyboard.press("Tab");
    await sleep(500);
  }
  return { ok: true };
}

/** 规格矩阵：按维度值补齐/清理，校验行数 = 笛卡尔积（自愈，最多 3 轮） */

/**
 * 类目自带「规格/属性」区块填充（通用探测，不写死类目名）
 *
 * 实测（地毯类目 2026-11-23）：
 *  - 「颜色分类」：主色 + 备注 成对输入，填一组后会自动多出空行；它是**商品级属性**，不是 SKU 维度
 *    （删掉「颜色」规格类型后矩阵只剩尺寸 5 行，可证）
 *  - 「厚度」：checkbox 勾选 + 自定义厚度(mm) 输入；同类目只有一个厚度时可留空，测试时可填值
 *
 * 因此本函数只负责：把这些"自带区块"填上值，SKU 矩阵仍由 ensureSpecTable 建规格类型。
 * 返回值用于日志与校验：{ colorCat: {filled}, thickness: {checked, filled} }
 */
export async function fillCatalogBuiltinZones(page, dimNames, dimValues, attributes = {}, decisions = {}, opts = {}) {

  // decisions：{ 自带区标签: 维度名 | "ignore" } —— 由用户确认后写进 run-config.builtinDecisions
  // 探测到但**没能自动匹配**的自带区会进 unmatched，调用方必须先问用户再决定（不要静默走规格类型）
  // ── 实时探测 + 通用填充（不写死类目名）──
  // 扫「商品规格」区：短中文标签 + 控件；同义词把标签与维度配对；
  // 文本型按 **placeholder 特征**定位值框（成组时第二个=备注，不会被误填）；复选框型勾选+可选填值。
  const SYN = {
    颜色: ["颜色分类", "颜色", "花色", "色系", "主色"],
    尺寸: ["尺寸", "尺码", "大小"],
    厚度: ["厚度", "薄厚"],
    款式: ["款式", "样式", "型号"],
    材质: ["材质", "面料"],
    克重: ["克重", "平方克重", "重量", "毯重"],
  };
  const NOISE = /商品规格|请依据|请选择|请输入|添加|定制规格|删除|排序|上传|展开|收起|自定义|全部|批量|搜索/;

  // ① 探测
  const scan = await page
    .evaluate(() => {
      const n = (s) => (s || "").replace(/\s+/g, " ").trim();
      const vis = (e) => !!(e && e.offsetParent);
      const spec = [...document.querySelectorAll("*")].filter(
        (e) => vis(e) && !e.children.length && n(e.textContent) === "商品规格",
      )[0];
      if (!spec) return { ok: false, zones: [] };
      let block = spec;
      for (let i = 0; i < 7 && block; i++) {
        block = block.parentElement;
        if (block && block.querySelectorAll("input").length >= 1) break;
      }
      if (!block) return { ok: false, zones: [] };
      // ★ 4.3（跨类目报告 2026-12-04）：服装类的「尺码模板下拉（通用/中国码/欧码…）」
      //   也是短标签，但它们是**模板下拉项/分组 tab**，不是自带区 → 要排除
      const SKIP = /商品规格|请依据|请选择|请输入|添加|定制规格|删除|排序|上移|下移|左移|右移|置顶|上传|展开|收起|自定义|全部|批量|搜索|规格类型|本地上传|图片空间|模板|全屏编辑|已启用|库存扣减方式|^元$|满\d+件|批量设置|^折$|^件$|^通用$|^中国码$|^欧码$|^英码$|^德码$|^美码$|^均码$|^日本码$|^韩国码$/;
      const zones = [];
      const seen = new Set();
      const ignored = [];
      const labels = [...block.querySelectorAll("*")].filter((e) => {
        if (!vis(e) || e.children.length) return false;
        // ★ 排除下拉浮层 / 分组 tab 里的节点
        if (e.closest('[role="listbox"], [role="option"], [role="tab"], [class*="dropdown"], [class*="Dropdown"], [class*="listbox"], [class*="tabs"], [class*="Tabs"]')) return false;
        const t = n(e.textContent);
        if (!t || t.length > 6) return false;          // 标签都很短；长文本多为提示
        if (SKIP.test(t)) return false;
        return /[一-龥]/.test(t);
      });
      for (const lab of labels) {
        const name = n(lab.textContent);
        if (seen.has(name)) continue;
        let row = lab;
        let hit = null;
        for (let i = 0; i < 4 && row; i++) {
          row = row.parentElement;
          if (!row) break;
          const ins = [...row.querySelectorAll("input")].filter(vis);
          if (!ins.length) continue;
          const txt = ins.filter((x) => x.type === "text" || x.type === "number");
          const cbx = ins.filter((x) => x.type === "checkbox");
          // 真实控件：文本输入要有非空 placeholder（"选择或输入主色"/"备注（偏深/浅等）"/"自定义厚度"）
          const phs = txt.map((x) => x.placeholder || "").filter(Boolean);
          if (!cbx.length && !phs.length) continue;
          hit = { text: txt.length, checkbox: cbx.length, placeholders: txt.map((x) => x.placeholder || "").slice(0, 4) };
          break;
        }
        if (!hit) continue;
        // ★ 占位符全是「规格类型1/2…」的是**规格类型输入位**（用户填维度名的地方），不是维度值区
        const phAll = hit.placeholders || [];
        if (phAll.length && phAll.every((p) => /规格类型\s*/i.test(String(p || "")))) {
          ignored.push({ label: name, reason: "spec_type_input", ph: phAll.slice(0, 2) });
          continue;
        }
        // ★ L3（修复说明）：**范围限定**——排除「价格及库存」表格里的行
        //   （那里也有很多短标签：库存/拼单价/单买价/规格编码/启用·停用）
        {
          let anc = lab;
          let inPrice = false;
          for (let i3 = 0; i3 < 10 && anc; i3++) {
            anc = anc.parentElement;
            if (!anc) break;
            const t3 = n(anc.textContent || '').slice(0, 200);
            if (/价格及库存|批量设置|规格编码|拼单价|单买价/.test(t3) && t3.length < 120) {
              inPrice = true;
              break;
            }
          }
          if (inPrice) {
            ignored.push({ label: name, reason: 'price_table_ui' });
            continue;
          }
        }
        seen.add(name);
        // ★ L7（修复说明）：记录**单位候选 + 是否数值框**
        //   用户不可能知道要填「10」而不是「10片/盒」→ profile 里要有约束信息
        let _unitOptions = [];
        let _numeric = false;
        try {
          let row2 = lab;
          for (let i2 = 0; i2 < 5 && row2; i2++) {
            row2 = row2.parentElement;
            if (!row2) break;
            const sel = row2.querySelector('select, [class*="select"], [role="combobox"]');
            if (sel) {
              const opts = sel.tagName === 'SELECT'
                ? [...sel.options].map((o) => String(o.textContent || '').trim())
                : [...sel.querySelectorAll('[role="option"], li, [class*="option"]')].map((o) => (o.textContent || '').trim());
              const _u = [...new Set(opts.filter((x) => x && x.length <= 6))];
              if (_u.length && !_unitOptions.length) _unitOptions = _u.slice(0, 8);
            }
          }
          _numeric = /自定义(净含量|包装规格|厚度|克重|重量|尺码)/.test(hit.placeholders.join('|'))
            || (hit.text > 0 && /数字|量|重|幅/.test(name));
        } catch (e) {}
        zones.push({ label: name, ...hit, unitOptions: _unitOptions, numeric: _numeric });
      }
      return { ok: true, zones, ignored };
    })
    .catch(() => ({ ok: false, zones: [] }));

  const ZONES = Array.isArray(scan.zones) ? scan.zones : [];
  const IGNORED = Array.isArray(scan.ignored) ? scan.ignored : [];
  const findZone = (dim) => {
    const base = String(dim).replace(/分类$/, "").replace(/\s+/g, "");
    const cands = SYN[base] || [String(dim)];
    return (
      ZONES.find((z) => z.label.length <= 6 && cands.some((c) => z.label === c)) ||          // 精确优先
      ZONES.find((z) => z.label.length <= 6 && cands.some((c) => z.label.includes(c))) ||
      null
    );
  };

  const out = {
    probe: ZONES.map((z) => ({
      label: z.label,
      shape: z.checkbox > 0 ? "checkbox+" + (z.text > 0 ? "number" : "none") : z.text > 1 ? "text-pair" : "text",
      ph: z.placeholders || [],
      ...(Array.isArray(z.unitOptions) && z.unitOptions.length ? { unitOptions: z.unitOptions } : {}),
      ...(z.numeric ? { numeric: true } : {}),
    })),
    ignored: IGNORED.map((x) => x.label + "(" + x.reason + ")"),
    filled: {},
    skipped: [],
    unmatched: [],
    decisionsUsed: {},
  };

  // 值框定位：优先按 placeholder 特征（zone.placeholders 里第一个非备注的），否则按组宽取第 k 组第 1 框
  const locateValueBox = async (zone, k) => {
    const valuePh = (zone.placeholders || []).find((p) => p && !/备注/.test(p)) || "";
    return page
      .evaluate((a) => {
        const n = (s) => (s || "").replace(/\s+/g, " ").trim();
        const vis = (e) => !!(e && e.offsetParent);
        const L = [...document.querySelectorAll("*")].filter((e) => vis(e) && !e.children.length && n(e.textContent) === a.label)[0];
        if (!L) return null;
        let row = L;
        for (let i = 0; i < 4 && row; i++) {
          row = row.parentElement;
          if (!row) break;
          // 该 zone 所在容器的祖先里找所有文本输入框（含后续自动新增的行）
          const scope = row.parentElement || row;
          const all = [...scope.querySelectorAll("input")].filter(vis).filter((x) => x.type === "text" || x.type === "number");
          if (!all.length) continue;
          let target = null;
          if (a.valuePh) {
            target = all.find((x) => !(x.value || "").trim() && (x.placeholder || "").indexOf(a.valuePh) >= 0);
          }
          if (!target) {
            const groupW = Math.max(1, a.groupW || 1);
            const idx = a.k * groupW;
            target = all[idx] || null;
            if (target && (target.value || "").trim()) target = all.find((x) => !(x.value || "").trim()) || null;
          }
          if (!target) return null;
          target.scrollIntoView({ block: "center" });
          const r = target.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        }
        return null;
      }, { label: zone.label, valuePh, k, groupW: zone.text })
      .catch(() => null);
  };

  const locateCheckbox = async (label) =>
    page
      .evaluate((lab) => {
        const n = (s) => (s || "").replace(/\s+/g, " ").trim();
        const vis = (e) => !!(e && e.offsetParent);
        const L = [...document.querySelectorAll("*")].filter((e) => vis(e) && !e.children.length && n(e.textContent) === lab)[0];
        if (!L) return null;
        let row = L;
        for (let i = 0; i < 4 && row; i++) {
          row = row.parentElement;
          if (!row) break;
          const cb = [...row.querySelectorAll("input[type=checkbox]")].filter(vis)[0];
          if (!cb) continue;
          cb.scrollIntoView({ block: "center" });
          const r = cb.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), checked: !!cb.checked };
        }
        return null;
      }, label)
      .catch(() => null);

  // ② 文本型：逐值填「值框」，备注框保持空
  const fillTextZone = async (zone, values) => {
    const done = [];
    for (let k = 0; k < values.length; k++) {
      const pos = await locateValueBox(zone, k);
      if (!pos) break;
      await page.mouse.click(pos.x, pos.y, { label: "builtin " + zone.label });
      await sleep(300);
      await page.keyboard.insertText(String(values[k]));
      await sleep(950);
      await page.keyboard.press("Enter").catch(() => {});
      await sleep(1000);
      done.push(String(values[k]));
    }
    return { mode: "text", filled: done, want: values.length };
  };

  // ③ 复选框 + 数值
  const fillCheckboxZone = async (zone, values) => {
    // 复选框型（厚度等）—— ★ 多值：在**多个数字输入框**里分别填，填了就自动勾上（不用点选框）
    //   截图实测：☑4mm ☑6mm ☑8mm ☐自定义厚度 → 有多个框，逐个填即可
    //   值来源：维度值 values（多值优先） > attributes[zone.label] > attributes["厚度"]
    const MODE = String(opts && opts.checkboxValue ? opts.checkboxValue : "auto").toLowerCase();
    let wants = (values || []).map((x) => String(x).trim()).filter(Boolean);
    if (!wants.length) {
      const a1 = (attributes && ((attributes[zone.label] || [])[0] || (attributes["厚度"] || [])[0])) || "";
      if (a1) wants = [String(a1).trim()];
    }
    if (MODE === "skip") wants = [];



    const phs = (zone.placeholders || []).filter((p) => /厚度|自定义/.test(p));
    const filled = [];
    // ★ 新形态（服装类尺码，用户截图 2026-12-04）：尺码是**纯 checkbox 多选**，
    //   没有数字输入框（只有一个「自定义尺码」）→ 先按「行文本匹配」勾选，勾不上的再填数字
    {
      const _checked = await page
        .evaluate(({ label, vals }) => {
          const n = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
          const vis = (e) => !!(e && e.offsetParent);
          const zoneEl = [...document.querySelectorAll('div,section,li,tr')]
            .filter((e) => vis(e) && n(e).includes(label) && e.querySelector('input[type="checkbox"]'))
            .sort((a, b) => n(a).length - n(b).length)[0];
          const scope = zoneEl || document;
          const cbs = [...scope.querySelectorAll('input[type="checkbox"]')].filter(vis);
          const rowText = (cb) => {
            let p = cb.closest('label,div,li,tr');
            for (let i = 0; i < 4 && p; i++) {
              const t = n(p);
              if (t && t.length <= 40) return t;
              p = p.parentElement;
            }
            return '';
          };
          const done = [];
          const miss = [];
          for (const v of vals) {
            const vv = String(v ?? '').trim();
            if (!vv) continue;
            const cb = cbs.find((c) => {
              const t = rowText(c);
              if (!t) return false;
              if (/\u81ea\u5b9a\u4e49/.test(t)) return false;
              return t === vv || t.startsWith(vv) || t.includes(vv);
            });
            if (cb) { if (!cb.checked) cb.click(); done.push(vv); } else { miss.push(vv); }
          }
          return { done, miss };
        }, { label: zone.label, vals: wants })
        .catch(() => ({ done: [], miss: wants }));
      filled.push(...(_checked.done || []));
      wants = _checked.miss || [];
      if ((_checked.done || []).length) console.log('[上架] ⑤d 自带区「' + zone.label + '」勾选=' + JSON.stringify(_checked.done));
    }

    for (let k = 0; k < wants.length; k++) {
      const pos = await locateValueBox({ ...zone, placeholders: phs }, k);
      if (!pos) break;
      await page.mouse.click(pos.x, pos.y, { label: "builtin-val " + zone.label + " #" + (k + 1) });
      await sleep(200);
      await page.keyboard.insertText(String(wants[k]).replace(/[^\d.]/g, "") || String(wants[k]));
      await sleep(400);
      // ★★ 关键：必须用**真实鼠标**点一下页面空白处方可触发 blur，
      //   否则平台不提交这个值 → 价格表只生成前面那一行（实测：厚度填 2 个只生成 1 行）
      //   （page.evaluate 里的 el.blur()/body.click() 是合成事件，React 不响应）
      const _blank = await page
        .evaluate((label) => {
          const n = (e) => (e && (e.innerText || e.textContent) ? String(e.innerText || e.textContent).replace(/\s+/g, " ").trim() : "");
          const vis = (e) => !!(e && e.offsetParent);
          // 优先点该区块的 label 文本（不会触发任何操作，但会 blur）
          const labs = [...document.querySelectorAll("label,span,div,p")].filter(
            (e) => vis(e) && !e.querySelector("input") && n(e).startsWith(label) && n(e).length < label.length + 20,
          );
          const el = labs[0];
          if (el) {
            el.scrollIntoView({ block: "center" });
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.x + 12), y: Math.round(r.y + r.height / 2) };
          }
          return null;
        }, zone.label)
        .catch(() => null);
      if (_blank) await page.mouse.click(_blank.x, _blank.y, { label: "blur " + zone.label }).catch(() => {});
      await sleep(500);
      await page.keyboard.press("Tab").catch(() => {});
      await sleep(300);
      filled.push(wants[k]);
    }
    const cb = await locateCheckbox(zone.label).catch(() => null);
    return { mode: "checkbox", checked: !!cb, filled, value: filled.join(",") || null };
  };

  // ④ 维度 → 自带区
  for (let i = 0; i < (dimNames || []).length; i++) {
    const dim = dimNames[i];
    const zone = findZone(dim);
    if (!zone) {
      out.skipped.push(String(dim));
      continue;
    }
    const values = (dimValues[i] || []).map(String);
    // ★ 服装类尺码（2026-12-04）：有 checkbox 就**先试勾选**，
    //   勾上了就用它（尺码的 placeholder 是「未使用模板」，不能据此判断走文本路径）
    // ★★ 服装类尺码（用户 2026-12-07）：先点「中国码」radio → 再勾 S/M/L/XL/2XL/3XL
    //   结构：radio（模板）+ checkbox（尺码值），和厚度/净含量那种「勾选+数字框」不同
    let r = null;
    if (/^\u5c3a\u7801$/.test(String(zone.label || '').trim()) || /\u5c3a\u7801/.test(String(dim || ''))) {
      const _sz = await fillSizeZone(page, values, { template: opts.sizeTemplate || '\u4e2d\u56fd\u7801' }).catch((e) => ({ ok: false, err: String(e.message).slice(0, 90) }));
      console.log('[上架] ⑤d 尺码区 =', JSON.stringify(_sz).slice(0, 400));
      if (_sz && Array.isArray(_sz.filled) && _sz.filled.length) {
        r = { mode: 'size_zone', filled: _sz.filled, want: values.length, checked: _sz.checked };
        // ★★ 勾完码数 → 平台会出现「尺码表」（身高/体重必填），不填会报
        //   「N个规格值尺码信息未填写正确」
        try {
          const _chartAll = opts.sizeChart || SIZE_CHART_CN;
          const _chart = {};
          for (const sz of _sz.filled) {
            if (_chartAll[sz]) _chart[sz] = _chartAll[sz];
          }
          // ★ v1.2.3：尺码表自动填暂时**停用**（实测不稳：灰度表定位/懒渲染/坐标失效）
          //   尺码区（勾 S/M/L/XL/2XL/3XL）已经可用；尺码表需要时用 CFG.sizeChartFill='1' 手动开启
          if (String(CFG.sizeChartFill || '') !== '1') {
            r.sizeChart = { skipped: 'disabled_by_default' };
          } else if (Object.keys(_chart).length) {
            await sleep(1500);   // 等尺码表渲染
            const _ch = await fillSizeChart(page, _chart).catch((e) => ({ ok: false, err: String(e.message).slice(0, 90) }));
            console.log('[上架] ⑤d 尺码表 =', JSON.stringify(_ch).slice(0, 500));
            r.sizeChart = { ok: !!_ch.ok, filled: _ch.filled, missed: _ch.missed, readback: _ch.readback };
          }
        } catch (e) {
          r.sizeChart = { err: String(e.message).slice(0, 80) };
        }
      }
    }
    if (!r) {
      r = zone.checkbox > 0
        ? await (async () => {
            const _cbz = await fillCheckboxZone(zone, values).catch(() => null);
            if (_cbz && Array.isArray(_cbz.filled) && _cbz.filled.length) return _cbz;
            return await fillTextZone(zone, values);
          })()
        : await fillTextZone(zone, values);
    }
    out.filled[String(dim)] = { label: zone.label, ...r };
  }

  // ⑤ 额外自带区（维度表里没有，如厚度）：勾选 + 属性有值则填
  for (const z of ZONES) {
    const already = Object.values(out.filled).some((x) => x && x.label === z.label);
    if (already) continue;
    const av = attributes ? attributes[z.label] || attributes["厚度"] : null;
    if (z.checkbox > 0 && av && av.length) {
      out.filled[z.label] = { label: z.label, ...(await fillCheckboxZone(z, av)) };
    }
  }

  // ⑥ 用户决策：把「没能自动匹配」的自带区绑到某个维度（或显式忽略）
  const filledByLabel = new Set(Object.values(out.filled).map((x) => x && x.label));
  for (const z of ZONES) {
    if (filledByLabel.has(z.label)) continue;
    const dec = decisions ? decisions[z.label] : null;
    if (!dec) {
      out.unmatched.push({ label: z.label, shape: z.checkbox > 0 ? "checkbox+number" : z.text > 1 ? "text-pair" : "text", ph: z.placeholders });
      continue;
    }
    if (String(dec).toLowerCase() === "ignore") {
      out.decisionsUsed[z.label] = "ignore";
      continue;
    }
    const idx = (dimNames || []).findIndex((d) => String(d) === String(dec) || String(d).replace(/分类$/, "") === String(dec));
    if (idx < 0) {
      out.unmatched.push({ label: z.label, shape: "unknown", ph: z.placeholders, decisionInvalid: String(dec) });
      continue;
    }
    const values = (dimValues[idx] || []).map(String);
    const r = z.checkbox > 0 ? await fillCheckboxZone(z, values) : await fillTextZone(z, values);
    out.filled[String(dimNames[idx])] = { label: z.label, byDecision: String(dec), ...r };
    out.skipped = (out.skipped || []).filter((d) => String(d) !== String(dimNames[idx]));
    out.decisionsUsed[z.label] = String(dec);
  }

  return out;
}

export async function ensureSpecTable(page, dimNames, dimValues, { maxRound = 3, precheck = true, expectRows = 0 } = {}) {
  // expectRows：维度可能由「类目自带区块」承载（如颜色分类不建规格类型），矩阵行数仍按全维度乘积校验
  const expect = Number(expectRows) > 0
    ? Number(expectRows)
    : (dimValues[0] || []).length * (dimValues[1] || []).length;
  // 预检：值里带非法字符会让平台把矩阵建成 0 行，必须在点任何东西之前拦下来
  if (precheck) {
    const sv = validateSpecValues(dimNames, dimValues);
    if (!sv.ok) {
      return { ok: false, reason: "spec_value_precheck_failed", specValueProblems: sv.bad, expect, matrix: null, rounds: 0, logLines: [] };
    }
  }
  const logLines = [];

  // ★★ 先删掉页面**默认已有**的规格类型：
  //   实测：某些类目进页面就默认给「规格类型1=尺寸 / 规格类型2=款式」，
  //   而我方要放「款式」在类型1 → 款式已被类型2 占用 → 类型1 的下拉里根本没有它（同类型不能重复用）
  {
    for (let k = 0; k < 3; k++) {
      const del = await page
        .evaluate(() => {
          const n = (e) => (e.innerText || '').replace(/\s+/g, ' ').trim();
          const btns = [...document.querySelectorAll('a,button,span')].filter((e) => e.offsetParent && /删除规格类型/.test(n(e)));
          if (!btns.length) return 0;
          btns[btns.length - 1].click();   // 从最后一个删
          return btns.length;
        })
        .catch(() => 0);
      if (!del) break;
      await sleep(900);
      // 可能弹确认框
      await page
        .evaluate(() => {
          const n = (e) => (e.innerText || '').replace(/\s+/g, ' ').trim();
          // 确认按钮文案可能是「确定 / 确认 / 是 / 删除」
          const ok = [...document.querySelectorAll('button')].filter(
            (e) => e.offsetParent && /^(确定|确认|是|删除|好的)$/.test(n(e)),
          );
          if (ok.length) ok[ok.length - 1].click();
        })
        .catch(() => {});
      await sleep(700);
      log('⑥ 清空默认规格类型（第 ' + (k + 1) + ' 次）');
    }
  }

  // ★ 规格类型：逐行创建并立即命名（PDD 要先给上一行命名，才允许「添加规格类型」加下一行）
  {
    const hasType = async (i) =>
      page.evaluate((ph) => !!document.querySelector('input[placeholder="' + ph + '"]'), i === 0 ? "规格类型1" : "规格类型2").catch(() => false);

    for (let i = 0; i < Math.min(2, (dimNames || []).length); i++) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (await hasType(i)) break;
        const r = await clickAddSpecType(page, { expectN: i + 1 }).catch((e) => ({ ok: false, reason: e.message }));
        log("⑥ 添加规格类型" + (i + 1) + "（第" + attempt + "次）=", JSON.stringify(r).slice(0, 140));
        await sleep(1200);
        if (await hasType(i)) break;
      }
      const want = String(dimNames[i]);
      const cur = await readSpecGroups(page, dimNames);
      const now = i === 0 ? cur.type1 : cur.type2;
      if (now !== want) {
        const r = await setSpecType(page, i, want).catch((e) => ({ ok: false, err: String(e.message).slice(0, 80) }));
        log("⑥ 规格类型" + (i + 1) + " 设为 " + want + " =", JSON.stringify(r).slice(0, 120));
        for (let k = 0; k < 3; k++) {
          await sleep(800);
          const chk = await readSpecGroups(page, dimNames);
          const v = i === 0 ? chk.type1 : chk.type2;
          if (v === want) break;
        }
      }
    }
  }

  // ★ 值：多删少补，然后跨窗口校验组合数
  for (let round = 1; round <= maxRound; round++) {
    const st = await readSpecGroups(page, dimNames);
    // 清理多余
    for (let g = 0; g < 2; g++) {
      const want = (dimValues[g] || []).map(String);
      for (const v of st.groups[g] || []) {
        if (!want.includes(v)) {
          const r = await removeSpecValue(page, g + 1, v).catch(() => ({ ok: false }));
          logLines.push({ round, action: "remove", dim: g + 1, value: v, r });
        }
      }
    }
    // 补齐缺失
    for (let g = 0; g < 2; g++) {
      const want = (dimValues[g] || []).map(String);
      for (const v of want) {
        const now = await readSpecGroups(page, dimNames);
        if ((now.groups[g] || []).includes(v)) continue;
        let r = await robustCommitSpecValue(page, g + 1, v).catch(() => ({ ok: false }));
        // ★★ 2026-12-21（报告：⑥ 规格表 spec_table_not_ok 仍偶发）：
        //   实测颜色/尺寸的规格值约「隔一个失败一个」（simple_no_land）→ 每轮只涨 3~4 个值，
        //   3 轮凑不齐 108 行。
        //   → 失败后**等一下再确认 / 再补一次**（有时值其实已落，只是回读时输入框已清空）。
        if (!r || !r.ok) {
          await sleep(600);
          const chk = await readSpecGroups(page, dimNames).catch(() => null);
          if (chk && (chk.groups[g] || []).includes(v)) {
            r = { ...(r || {}), ok: true, landedAfter: "check" };
          } else {
            const r2 = await robustCommitSpecValue(page, g + 1, v).catch(() => ({ ok: false }));
            if (r2 && r2.ok) r = { ...r2, retried: true };
            else r = { ...(r || {}), retry: (r2 && (r2.reason || r2.err || r2.where)) || "retry_failed" };
          }
        }
        logLines.push({ round, action: "add", dim: g + 1, value: v, r });
      }
    }
    await commitSpecTail(page).catch(() => {});
    await sleep(600);
    const fin = await readSpecGroups(page, dimNames);
    const domRows = fin.rows;
    const cnt = domRows >= expect ? { count: domRows } : await countMatrixKeys(page, dimNames, dimValues).catch(() => ({ count: domRows }));
    if (cnt.count === expect) {
      return {
        ok: true,
        expect,
        matrix: { rows: cnt.count, domRows, type1: fin.type1, type2: fin.type2, groups: fin.groups },
        rounds: round,
        logLines,
      };
    }
  }

  // 走到这里仍不齐 → 用插件同款「真凶维度值删值重提交」自愈
  const rep = await repairSpecMatrix(page, dimNames, dimValues).catch((e) => ({ ok: false, reason: String(e.message).slice(0, 120) }));
  const fin = await readSpecGroups(page, dimNames);
  const cnt2 = await countMatrixKeys(page, dimNames, dimValues).catch(() => ({ count: fin.rows }));

  // ★★ 2026-12-21：**失败要带 reason + 诊断**（原来这里不返回 reason → 上层报 spec_table_not_ok:""）
  //   实测 failure：round1 18 行/round2 18/round3 22 → 108 期望 → 空 reason 完全看不出发生了什么
  const _ok2 = rep.ok === true || cnt2.count === expect;
  const _failMap = new Map();
  for (const x of logLines || []) {
    if (x.action !== "add" || !x.r || x.r.ok === true) continue;
    const kk = x.dim + "|" + x.value;
    if (!_failMap.has(kk)) {
      _failMap.set(kk, {
        dim: x.dim,
        value: String(x.value).slice(0, 40),
        reason: x.r.reason || x.r.where || x.r.err || "unknown",
        round: x.round,
      });
    }
  }
  const _failed = [..._failMap.values()].slice(0, 12);
  const _diag = {
    rounds: maxRound,
    expect,
    got: cnt2.count,
    domRows: fin.rows,
    type1: fin.type1,
    type2: fin.type2,
    groups: fin.groups,
    failedCount: _failMap.size,
    failed: _failed,
    repaired: rep && (rep.ok === true ? "ok" : String(rep.reason || "not_ok").slice(0, 80)),
  };
  return {
    ok: _ok2,
    expect,
    matrix: { rows: cnt2.count, domRows: fin.rows, type1: fin.type1, type2: fin.type2, groups: fin.groups },
    repaired: rep,
    logLines,
    reason: _ok2 ? null : ("spec_table_incomplete: " + cnt2.count + "/" + expect + " rows, rounds=" + maxRound + ", failed=" + _failMap.size),
    diagnostics: _diag,
  };
}

/** 矩阵自愈（插件 repairSpecMatrix 同义）：跨窗口数组合 → 找「真凶维度值」→ 删值重提交 */
export async function countMatrixKeys(page, dimNames, dimValues) {
  const D0 = (dimValues[0] || []).map(String);
  const D1 = (dimValues[1] || []).map(String);
  const tok = (v) => { const x = String(v ?? ""); const i = x.search(/[*（(【\[]/); return i > 0 ? x.slice(0, i) : x; };
  const T1 = D1.map(tok);
  const meta = await getScrollMeta(page);
  const seen = new Set();
  const maxSh = (meta.scrollHeight || 4000) + 400;
  const adapt = Math.max(150, Math.ceil(maxSh / 40));
  let sticky0 = "";
  for (let st = 0; st <= maxSh; st += adapt) {
    await scrollTopTo(page, st, meta.depth);
    await sleep(140);
    const r = await page.evaluate(
      ({ D0, D1, T1, stickyIn }) => {
        let sticky = stickyIn;
        const out = [];
        for (const tr of [...document.querySelectorAll("tbody tr")].filter((tr) => !tr.closest("[data-dsh-chart]"))) {
          const text = (tr.textContent || "").replace(/\s+/g, " ").trim();
          for (const v of D0) {
          if (text.includes(v)) { sticky = v; break; }
          // 颜色分类等自带维度会把值拆成「主色 + 备注」两个 chip，行文本里是 "卡其色 经典百搭/自由拼接"
          const j1 = String(v).indexOf("【");
          if (j1 > 0) {
            const main = String(v).slice(0, j1).trim();
            const j2 = String(v).indexOf("】", j1);
            const note = String(v).slice(j1 + 1, j2 > 0 ? j2 : undefined).trim();
            if (main && text.includes(main) && (!note || text.includes(note))) { sticky = v; break; }
          }
        }
          let d1 = "";
          for (let i = 0; i < D1.length; i++) if (text.includes(D1[i])) { d1 = D1[i]; break; }
          if (!d1) for (let i = 0; i < D1.length; i++) {
            const tk = T1[i];
            if (!tk || tk === D1[i]) continue;
            if (T1.filter((x) => x === tk).length > 1) continue;
            if (text.includes(tk)) { d1 = D1[i]; break; }
          }
          if (sticky && d1) out.push(sticky + "|" + d1);
        }
        return { sticky, keys: out };
      },
      { D0, D1, T1, stickyIn: sticky0 }
    );
    sticky0 = r.sticky;
    for (const k of r.keys) seen.add(k);
    if (seen.size >= D0.length * D1.length) break;
  }
  return { count: seen.size, expect: D0.length * D1.length, keys: [...seen] };
}

/**
 * 设置规格类型的名称（**照抄插件 setSpecType**）：
 *  ① 打开该输入框的 ST_select 包装节点（裸 input 点击会点到表头）；
 *  ② 在弹出的 portal 里找 [role=option]，按「全等 → 前缀 → 包含」匹配；
 *  ③ 读回 input[placeholder=规格类型N].value 校验。
 */
export async function setSpecType(page, typeIndex, name) {
  const ph = typeIndex === 0 ? "规格类型1" : "规格类型2";

  // ★ 用**真实鼠标点击**打开下拉：合成 MouseEvent 只会渲染「简化列表」（29 项、无常用款），
  //   真实点击才是完整列表（30 项、含款式）—— 实测同一输入框两者内容不同
  const _openPos = await page
    .evaluate((ph2) => {
      const inp = document.querySelector('input[placeholder="' + ph2 + '"]');
      if (!inp) return null;
      let target = inp;
      let n = inp;
      for (let i = 0; i < 8 && n; i++) {
        if (/ST_selectValueSingle|selectValue|ST_select/i.test(String(n.className || ''))) {
          target = n;
          break;
        }
        n = n.parentElement;
      }
      target.scrollIntoView({ block: 'center' });
      const r = target.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + Math.min(r.height / 2, 16)) };
    }, ph)
    .catch(() => null);
  if (_openPos) {
    await page.mouse.click(_openPos.x, _openPos.y, { label: 'open spec type ' + ph }).catch(() => {});
  }
  await sleep(800);

  // ★ 规格类型下拉是虚拟列表（只渲染前几项），目标类型在后面时**先打字过滤**才出现


  const _pickOne = () => {
    return page.evaluate((n) => {
      // ★ 只读「当前打开的那个下拉」里的选项：
      //   整页 querySelectorAll('[role=option]') 会混入别的下拉（如自带区/属性下拉），
      //   导致读到 29 项而不是当前面板的 30 项 → 目标项找不到
      const _vis = (e) => !!(e && e.offsetParent);
      const _panels = [...document.querySelectorAll('div,ul')].filter((e) => {
        if (!_vis(e)) return false;
        const cs = getComputedStyle(e);
        if (cs.position !== 'fixed' && cs.position !== 'absolute') return false;
        const r = e.getBoundingClientRect();
        if (!(r.width > 80 && r.height > 40)) return false;
        return /dropdown|Dropdown|PT_|popper|Popper|listbox|ST_/i.test(String(e.className || '')) || e.getAttribute('role') === 'listbox';
      });
      let opts = [];
      if (_panels.length) {
        // 取最靠下、且包含 option 那个面板（刚打开的通常在最下方/最上层）
        const withOpts = _panels
          .map((p) => ({ p, list: [...p.querySelectorAll('[role="option"]')] }))
          .filter((x) => x.list.length)
          .sort((a, b) => b.p.getBoundingClientRect().y - a.p.getBoundingClientRect().y);
        if (withOpts.length) opts = withOpts[0].list;
      }
      if (!opts.length) opts = [...document.querySelectorAll('[role="option"]')];
      if (!opts.length) return 'no_options';
      const t = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim();
      let target = opts.find((el) => t(el) === n);
      if (!target) target = opts.find((el) => {
        const x = t(el);
        return x === n || x.startsWith(n) || x.includes(n) || (x.length >= 2 && n.includes(x));
      });
      if (!target) return 'no_match[' + opts.length + ']:' + opts.map(t).slice(0, 30).join(',');
      target.click();
      return 'ok:' + t(target);
    }, name).catch(() => 'eval_failed');
  };
  const _scrollOptions = () => page.evaluate(() => {
    const opts = [...document.querySelectorAll('[role="option"]')];
    if (!opts.length) return 0;
    let box = opts[0].closest('[role="listbox"]') || opts[0].parentElement;
    let scrolled = 0;
    for (let i = 0; i < 4 && box; i++) {
      if (box.scrollHeight > box.clientHeight + 10) {
        box.scrollTop = Math.min(box.scrollHeight, box.scrollTop + Math.max(box.clientHeight * 3, 600));
        scrolled = 1;
        break;
      }
      box = box.parentElement;
    }
    return scrolled;
  }).catch(() => 0);

  // ★ 轮询等待列表渲染出目标项（实测：下拉刚打开 600ms 时列表还没渲染全，
  //   连「款式常用」这种第 2 项都可能读不到 → 读到 no_match）
  let picked = await _pickOne();
  let waited = 0;
  while (String(picked).startsWith('no_') && waited < 12) {
    await sleep(300);
    waited++;
    picked = await _pickOne();
  }
  // ★ 仍未命中 → 可能是「页面重渲染前的旧列表」：关掉下拉、重新打开、再读（最多 2 轮）
  //   （实测：刚建完规格表时立刻点开，读到 29 项旧列表；稳定后重开是 30 项、含「款式」）
  for (let k = 0; k < 2 && String(picked).startsWith('no_'); k++) {
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(500);
    await page
      .evaluate((ph2) => {
        const inp = document.querySelector('input[placeholder="' + ph2 + '"]');
        if (!inp) return null;
        let cur = inp;
        for (let i = 0; i < 8 && cur; i++) {
          if (/ST_selectValueSingle|selectValue|ST_select/i.test(String(cur.className || ''))) {
            cur.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            cur.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            cur.click();
            return 'reopen';
          }
          cur = cur.parentElement;
        }
        inp.click();
        return 'reopen-input';
      }, ph)
      .catch(() => null);
    await sleep(900);
    picked = await _pickOne();
  }
  // 还没命中 → 滚动下拉（超长列表兜底）
  for (let k = 0; k < 6 && String(picked).startsWith('no_'); k++) {
    const sc = await _scrollOptions();
    await sleep(350);
    picked = await _pickOne();
    if (!sc && String(picked).startsWith('no_')) break;
  }

  await sleep(600);

  const val = await page.evaluate((ph2) => {
    const el = document.querySelector('input[placeholder="' + ph2 + '"]');
    return el ? el.value : "";
  }, ph).catch(() => "");

  return { ok: val === name || String(picked).startsWith("ok:"), picked, val, want: name };
}

/**
 * 长时页内执行（**关键加速器**）：ego 的 page.evaluate 有 15s 硬上限，
 * 但 page.cdp('Runtime.evaluate', params, { timeout }) 可以放宽 —— 这样插件那种
 * 「整个滚动+填值循环塞进一次调用」的写法才可用。
 */
export async function evalLong(page, fnSource, arg, { timeoutMs = 120000 } = {}) {
  const expression = "(" + fnSource + ")(" + JSON.stringify(arg === undefined ? null : arg) + ")";
  const res = await page.cdp(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true },
    { timeout: timeoutMs }
  );
  if (!res) return null;
  if (res.exceptionDetails) {
    return { __error: String((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text).slice(0, 300) };
  }
  const r = res.result || {};
  return r.value === undefined ? r : r.value;
}

/**
 * 快速填 SKU 行（**插件 fillSkuRowsAndVerify 的 in-page 算法，用 evalLong 一次跑完**）。
 * 结构、判据与插件逐行一致：sticky 维度推导 → native setter 写 4 列 → 逐行读回比对。
 */
export async function fillSkuRowsCDP(page, P, { rounds = 2, step = 120, pauseMs = 70, timeoutMs = 180000 } = {}) {
  const dimNames = P.dimensions || [];
  const skus = P.skus || [];
  // ★ 单维（1 个维度）时行键只取第一维，不再拼出 "值|undefined"
  // ★ N 维（颜色分类|厚度|尺寸…）：单维只取第一维，多维全拼
  const _keyOf = (s2) => dimNames.map((d) => String(s2[d] ?? "")).join("|");
  const want = skus.map((s2) => [_keyOf(s2), s2]);
  const D0 = [...new Set(skus.map((s2) => String(s2[dimNames[0]] ?? "")))];
  // ★ 单规格（1 个维度）时 D1/T1 退化为「空串」，不再取 dimNames[1]（undefined 会让后面匹配失败）
  const D1 = dimNames.length > 1 ? [...new Set(skus.map((s2) => String(s2[dimNames[1]] ?? "")))] : [""];
  const tok = (v) => { const x = String(v ?? ""); const i = x.search(/[*（(【\[]/); return i > 0 ? x.slice(0, i) : x; };
  const T1 = dimNames.length > 1 ? D1.map(tok) : [""];
  const expected = skus.reduce((a, s2) => a + (Number(s2.stock) || 0), 0);
  // 每个维度的全部取值（N 维表格行匹配用）
  const DALL = dimNames.map((d) => [...new Set(skus.map((s2) => String(s2[d] ?? "")))]);
  const args = { D0, D1, T1, DALL, want, step, pauseMs };

  const FN = `async (a) => {
    const { D0, D1, T1, DALL, want, step, pauseMs } = a;
    const wmap = new Map(want);
    const norm = (x) => { const y = Number(String(x ?? "").trim()); return Number.isFinite(y) ? y.toFixed(4) : String(x ?? "").trim(); };
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    const setVal = (el, v) => {
      if (String(el.value) === String(v)) return false;
      setter.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    };
    const sc = (() => {
      let c = [...document.querySelectorAll("*")].filter((e) => e.querySelector && e.querySelector("tbody tr") && e.scrollHeight > e.clientHeight + 20 && /^(scroll|auto)$/.test(getComputedStyle(e).overflowY));
      if (!c.length) c = [...document.querySelectorAll("*")].filter((e) => e.tagName !== "HTML" && e.tagName !== "BODY" && e.scrollHeight > e.clientHeight + 40 && e.querySelector && e.querySelector("tbody tr"));
      return c;
    })();
    let n = document.querySelector("tbody tr")?.parentElement;
    while (n && n !== document.body) { if (n.scrollHeight > n.clientHeight + 20) sc.push(n); n = n.parentElement; }
    const all = [...new Set(sc)];
    const maxSh = Math.max(3000, ...all.map((e) => e.scrollHeight));
    const seen = new Map();
    let writes = 0;
    let sticky = "";
    const stepFn = () => {
      for (const tr of [...document.querySelectorAll("tbody tr")].filter((tr) => !tr.closest("[data-dsh-chart]"))) {
        const text = (tr.textContent || "").replace(/\s+/g, " ").trim();
        const _tds0 = [...tr.children].map((td) => (td.textContent || "").replace(/\s+/g, " ").trim());
        for (const v of D0) {
          const vv = String(v ?? "").trim();
          if (!vv) continue;
          // 优先：某个 td 完全等于值；否则退回整行 includes
          if (_tds0.some((t) => t === vv || t.startsWith(vv + " ") || t.startsWith(vv + "（") || t.startsWith(vv + "("))) {
            sticky = v;
            break;
          }
        }
        if (!sticky) for (const v of D0) if (text.includes(String(v ?? ""))) { sticky = v; break; }
        // ★ 行键（N 维）：合并单元格（rowspan）只在首行有值 → 每维各自 sticky
        //   实测：颜色分类 rowspan=4、厚度 rowspan=2；厚度列文本是 "4mm" 而值是 "4"
        const _tds = [...tr.children].map((td) => (td.textContent || "").replace(/\s+/g, " ").trim());
        const _matchTd = (v) => {
          const vv = String(v ?? "").trim();
          if (!vv) return false;
          return _tds.some((t) => {
            if (!t) return false;
            if (t === vv) return true;
            // "4mm".startsWith("4") 且长度差 ≤3（排除 "120x160cm" 这类长文本误配）
            return t.startsWith(vv) && t.length <= vv.length + 3;
          });
        };
        // 每维独立 sticky：本行能找到就更新，找不到沿用上一行（合并单元格）
        if (!stepFn.dimCur) stepFn.dimCur = new Array(DALL.length).fill("");
        const _cur = stepFn.dimCur;
        for (let di = 0; di < DALL.length; di++) {
          const arr = DALL[di] || [];
          let hit = "";
          for (let i = 0; i < arr.length; i++) {
            if (_matchTd(arr[i])) { hit = String(arr[i]); break; }
          }
          if (hit) _cur[di] = hit;
        }
        // 第一维必须有值（否则说明还没进入该分组）
        if (!_cur[0]) continue;
        // ★ B21：只要第 1 维有值就行——「只有自带区」形态下析建规格类型的维度（如尺寸）在每行都是空的
        if (!_cur[0]) continue;
        const key = _cur.join("|");
        const w = wmap.get(key);
        if (!w) continue;
        // ★ 价格表实时识别（不写死列位置）：读表头那一行，按列名匹配关键词 → 得到「输入列」顺序
        //   行内输入框再按这个顺序对齐，天然兼容任意维度列数 + 合并单元格（td 数量变化也不影响）
        if (!stepFn.inputCols) {
          const hr = [...document.querySelectorAll("tr")].find(
            (r) => /库存/.test(r.innerText || "") && /拼单价/.test(r.innerText || ""),
          );
          const ht = hr ? [...hr.children].map((c) => (c.innerText || "").replace(/\s+/g, " ").trim()) : [];
          const KEYS = [
            { key: "stock", re: /库存/ },
            { key: "group", re: /拼单价/ },
            { key: "single", re: /单买价/ },
            { key: "code", re: /规格编码/ },
            { key: "goodsCode", re: /商品编码/ },
            { key: "barCode", re: /条码/ },
            { key: "weight", re: /重量/ },
          ];
          stepFn.inputCols = ht
            .map((t, i) => {
              const m = KEYS.find((x) => x.re.test(t));
              return m ? { key: m.key, col: i, text: t } : null;
            })
            .filter(Boolean);
          stepFn.colIdx = {
            stock: (stepFn.inputCols.find((c) => c.key === "stock") || {}).col,
            group: (stepFn.inputCols.find((c) => c.key === "group") || {}).col,
            single: (stepFn.inputCols.find((c) => c.key === "single") || {}).col,
            code: (stepFn.inputCols.find((c) => c.key === "code") || {}).col,
          };
        }
        const ci2 = stepFn.colIdx || {};
        const tds = [...tr.children].filter((x) => x.tagName === "TD");
        // ❗合并单元格（颜色分类/厚度 rowspan）会让该行的 td **数量变少**，列号无法从前端对齐。
        // 价格列固定在行尾 → 从末尾倒推：状态(1) 规格编码(2) 预览图(3) 单买价(4) 拼单价(5) 库存(6)
        const pickEnd = (k) => {
          const td = tds[tds.length - k];
          if (!td) return null;
          return [...td.querySelectorAll("input")].find((x) => x.offsetParent && x.type !== "file") || null;
        };
        const pickCol = (i) => {
          // 兼容：若调用方仍传列号，仅当 tds 数量 >= 表头列数时按列取，否则返回 null（走倒推）
          if (i === null || i === undefined || i < 0) return null;
          const td = tds[i];
          if (!td || tds.length < (stepFn.colIdx && stepFn.colIdx.headCount ? stepFn.colIdx.headCount : 9)) return null;
          return [...td.querySelectorAll("input")].find((x) => x.offsetParent && x.type !== "file") || null;
        };
        // 行内可见文本输入（顺序 = DOM 顺序），与表头输入列顺序一一对齐
        const rowIns = [...tr.querySelectorAll('input[placeholder="请输入"]')]
          .filter((x) => x.offsetParent && x.type !== "file");
        const inputCols = stepFn.inputCols || [];
        const byName = (name) => {
          const ci = inputCols.findIndex((c) => c.key === name);
          return ci >= 0 ? rowIns[ci] || null : null;
        };
        let inStock = byName("stock") || pickEnd(6) || pickCol(ci2.stock);
        let inGroup = byName("group") || pickEnd(5) || pickCol(ci2.group);
        let inSingle = byName("single") || pickEnd(4) || pickCol(ci2.single);
        let inCode = byName("code") || pickEnd(2) || pickCol(ci2.code);
        // 兜底：表头没读到就按顺序取前 4 个
        if (!inStock || !inGroup || !inSingle || !inCode) {
          const inputs = [...tr.querySelectorAll('input[placeholder="请输入"]')].filter((e) => e.offsetParent);
          if (inputs.length < 4) continue;
          inStock = inStock || inputs[0];
          inGroup = inGroup || inputs[1];
          inSingle = inSingle || inputs[2];
          inCode = inCode || inputs[3];
        }
        const inputs = [inStock, inGroup, inSingle, inCode];
        const t = [String(w.stock), String(w.group_price), String(w.single_price), String(w.code)];
        for (let k = 0; k < 4; k++) if (inputs[k] && setVal(inputs[k], t[k])) writes++;
        const cell = (() => {
      const c0 = tr.querySelector("td.sku-preview-cell");
      if (c0) return c0;
      const hr = [...document.querySelectorAll("tr")].find((r) => /预览图/.test(r.innerText || "") && /库存/.test(r.innerText || ""));
      if (!hr) return null;
      const idx = [...hr.children].findIndex((c) => /预览图/.test(c.innerText || ""));
      return idx >= 0 && tr.children[idx] ? tr.children[idx] : null;
    })();
        const hasImg = !!(cell && (cell.querySelector("img") || cell.querySelector('[style*="background-image"]')));
        seen.set(key, { vals: inputs.map((e) => e.value), img: hasImg });
      }
    };
    all.forEach((e) => { e.scrollTop = 0; });
    window.scrollTo(0, 0);
    await new Promise((r2) => setTimeout(r2, 200));
    stepFn();
    for (let st = 0; st <= maxSh + 600; st += step) {
      all.forEach((e) => { e.scrollTop = st; });
      window.scrollTo(0, st);
      await new Promise((r2) => setTimeout(r2, pauseMs));
      stepFn();
    }
    let ok = 0, img = 0;
    const bad = [];
    for (const [k, g] of seen) {
      const w = wmap.get(k);
      if (!w) { bad.push(k); continue; }
      const same = norm(g.vals[0]) === norm(w.stock) && norm(g.vals[1]) === norm(w.group_price) && norm(g.vals[2]) === norm(w.single_price) && String(g.vals[3]) === String(w.code);
      if (same) ok++; else bad.push(k);
      if (g.img) img++;
    }
    const stockSum = [...seen.values()].reduce((x, y) => x + (Number(y.vals[0]) || 0), 0);
    // 诊断：列结构（表头单元格数、首行 td 数、每 td 输入框数），用于排查维度列/商品编码列导致的错位
    const diag = (() => {
      try {
        const hr = [...document.querySelectorAll("tr")].find((r) => /库存/.test(r.innerText || "") && /拼单价/.test(r.innerText || ""));
        const hc = hr ? [...hr.children] : [];
        const ftr = [...document.querySelectorAll("tbody tr")].filter((tr) => !tr.closest("[data-dsh-chart]")).find((t) => t.offsetParent);
        const tds = ftr ? [...ftr.children].filter((x) => x.tagName === "TD") : [];
        return {
          colIdx: stepFn.colIdx || null,
          headCount: hc.length,
          headTexts: hc.map((c) => (c.innerText || "").replace(/\s+/g, " ").trim().slice(0, 10)),
          tdCount: tds.length,
          tdInputs: tds.map((td) => [...td.querySelectorAll("input")].filter((x) => x.offsetParent).length),
          seenVals: [...seen.values()].slice(0, 3).map((g) => g.vals),
        };
      } catch (e) {
        return { err: String(e.message).slice(0, 80) };
      }
    })();
    return { writes, covered: seen.size, ok, img, bad: bad.slice(0, 6), stockSum, diag };
  }`;

  const t0 = Date.now();
  let last = await evalLong(page, FN, args, { timeoutMs }).catch((e) => ({ __error: String(e.message).slice(0, 200) }));
  if (last && last.__error) return { ok: false, err: last.__error, elapsedMs: Date.now() - t0 };
  last = { ...(last || {}), rounds: 1 };
  return { ...last, expected, elapsedMs: Date.now() - t0, method: "cdp_one_shot" };
}

/** 清空 SKU 行的库存（用于测速对比；仅测试用） */
export async function clearSkuStocksCDP(page) {
  const FN = `() => {
    let n = 0;
    for (const tr of [...document.querySelectorAll("tbody tr")].filter((tr) => !tr.closest("[data-dsh-chart]"))) {
      const inputs = [...tr.querySelectorAll('input[placeholder="请输入"]')].filter((e) => e.offsetParent);
      if (inputs.length !== 4) continue;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(inputs[0], "");
      inputs[0].dispatchEvent(new Event("input", { bubbles: true }));
      n++;
    }
    return n;
  }`;
  return evalLong(page, FN, null, { timeoutMs: 30000 });
}

// ─────────────────────────── ⑦ 填 SKU 行 ───────────────────────────

// ── 滚动机制（移植插件 getScrollMeta / scrollTopTo / makeStickyMapRow）──

/** 找 SKU 表的真实虚拟滚动容器 */
export async function getScrollMeta(page) {
  return page.evaluate(() => {
    let node = document.querySelector("tbody tr");
    let best = null;
    for (let i = 0; i < 15 && node; i++) {
      node = node.parentElement;
      if (!node) break;
      const sh = node.scrollHeight;
      const ch = node.clientHeight;
      if (sh > ch + 50 && ch > 200) {
        if (!best || sh > best.scrollHeight) best = { kind: "ancestor", depth: i, scrollHeight: sh, clientHeight: ch };
      }
    }
    if (best) return best;
    const sl = document.querySelector(".sku-list");
    if (sl && sl.scrollHeight > sl.clientHeight + 50) {
      return { kind: "sku-list", depth: -1, scrollHeight: sl.scrollHeight, clientHeight: sl.clientHeight };
    }
    return { kind: "none", depth: 3, scrollHeight: 4000, clientHeight: 0 };
  });
}

export async function scrollTopTo(page, st, depth = null) {
  await page.evaluate(
    ({ scrollTop, d }) => {
      const tr = document.querySelector("tbody tr");
      if (!tr) { window.scrollTo(0, Math.max(0, scrollTop)); return; }
      let node = tr;
      let target = null;
      let byDepth = null;
      for (let k = 0; k < 15 && node; k++) {
        node = node.parentElement;
        if (!node) break;
        const cs = getComputedStyle(node);
        const scrollable = node.scrollHeight > node.clientHeight + 20 && /auto|scroll/.test(cs.overflowY);
        if (d != null && d >= 0 && k === d) byDepth = node;
        if (!target && scrollable) target = node;
      }
      const el = byDepth || target;
      if (el) { try { el.scrollTop = scrollTop; } catch (_) {} return; }
      window.scrollTo(0, Math.max(0, scrollTop));
    },
    { scrollTop: st, d: depth }
  );
}

/** sticky 映射：行文本 → 该行的 sku（维度值可能被 rowspan 折叠，用 sticky 继承） */
export function makeStickyMapRow(dimNames, skuByKey) {
  const dimValues = dimNames.map((d) => [...new Set(Object.values(skuByKey).map((s2) => String(s2[d] ?? "").trim()).filter(Boolean))]);
  const sticky = dimNames.map(() => "");
  return {
    map(text, inputs, tds) {
      // ★ 与 ⑦ 填值同款匹配：优先按 td 单元格（精确 / startsWith 且长度差≤3），
      //   只在拿不到 tds 时退回整行 includes（合并单元格行靠 sticky 补齐）
      const _hasTds = Array.isArray(tds) && tds.length > 0;
      const _hit = (v) => {
        const vv = String(v ?? "").trim();
        if (!vv) return false;
        if (!_hasTds) return text.includes(vv);
        return tds.some((t) => {
          const tt = String(t || "").trim();
          if (!tt) return false;
          if (tt === vv) return true;
          return tt.startsWith(vv) && tt.length <= vv.length + 3;   // "4mm" 匹配 "4"
        });
      };
      dimValues.forEach((vals, di) => {
        for (const v of vals) if (_hit(v)) { sticky[di] = v; break; }
      });
      let best = null;
      let bestScore = -1;
      for (const [key, sku] of Object.entries(skuByKey)) {
        const parts = key.split("|");
        let score = 0;
        let all = true;
        parts.forEach((pp, i) => {
          if (pp && _hit(pp)) score += pp.length + 10;
          else if (sticky[i] && sticky[i] === pp) score += pp.length;
          else all = false;
        });
        if (all && score > bestScore) { bestScore = score; best = { key, sku }; }
      }
      if (!best) {
        const key = sticky.join("|");
        if (skuByKey[key]) best = { key, sku: skuByKey[key] };
      }
      if (!best) return null;
      return {
        key: best.key,
        sku: best.sku,
        text,
        stock: inputs[0] ?? "",
        group: inputs[1] ?? "",
        single: inputs[2] ?? "",
        code: inputs.length >= 4 ? inputs[inputs.length - 1] : inputs[3] ?? "",
        inputs,
      };
    },
    reset() { sticky.fill(""); },
    sticky: () => [...sticky],
  };
}

/** 跨滚动窗口读全表（插件互等价实现；Node 侧循环更稳） */
export async function readAllSkuRows(page, { rowFilter = null, mapRow = null, step = 220, pauseMs = 200, expectedRows = 0 } = {}) {
  const domRows = await page.evaluate(() => [...document.querySelectorAll("tbody tr")].filter((tr) => !tr.closest("[data-dsh-chart]")).filter((t) => t.offsetParent).length);
  const plainTable = expectedRows > 0 && domRows >= expectedRows;
  const meta = await getScrollMeta(page);
  const seen = new Map();
  const maxScroll = plainTable ? 0 : (meta.scrollHeight || 4000) + 400;
  const maxStepCount = 40;
  const adaptStep = Math.max(step, Math.ceil(maxScroll / maxStepCount));
  // 先把表滚回顶部并等待渲染，否则「上一次留在底部」会让首窗口漏读
  await scrollTopTo(page, 0, meta.depth);
  await sleep(400);
  const passes = expectedRows > 0 ? 2 : 1;
  for (let pass = 0; pass < passes; pass++) {
    if (pass > 0) { await scrollTopTo(page, 0, meta.depth); await sleep(300); }
    for (let st = 0; st <= maxScroll; st += adaptStep) {
    await scrollTopTo(page, st, meta.depth);
    await sleep(pauseMs);
    const rows = await page.evaluate(() => {
      return [...document.querySelectorAll("tbody tr")].filter((tr) => !tr.closest("[data-dsh-chart]"))
        .filter((tr) => tr.offsetParent)
        .map((tr) => {
          const vals = [...tr.querySelectorAll('input[placeholder="请输入"]')].filter((e) => e.offsetParent).map((e) => e.value);
          const cell = (() => {
      const c0 = tr.querySelector("td.sku-preview-cell");
      if (c0) return c0;
      const hr = [...document.querySelectorAll("tr")].find((r) => /预览图/.test(r.innerText || "") && /库存/.test(r.innerText || ""));
      if (!hr) return null;
      const idx = [...hr.children].findIndex((c) => /预览图/.test(c.innerText || ""));
      return idx >= 0 && tr.children[idx] ? tr.children[idx] : null;
    })();
          const img = (() => {
  const pvCell = cell;
  if (!pvCell) return false;
  if ([...pvCell.querySelectorAll("img")].some((i) => /pfs\.pinduoduo|pddpic/i.test(i.getAttribute("src") || ""))) return true;
  for (const el of [pvCell, ...pvCell.querySelectorAll("*")]) {
    const bg = (getComputedStyle(el).backgroundImage || "") + " " + (el.getAttribute && (el.getAttribute("style") || ""));
    if (/pfs\.pinduoduo|pddpic/i.test(bg)) return true;
  }
  return false;
})();
          return {
            text: (tr.textContent || "").replace(/\s+/g, " ").trim(),
            vals,
            img,
            // ★ td 文本列表：N 维行匹配靠它做精确比较（合并单元格行也能靠 sticky 补齐）
            tds: [...tr.children].map((td) => (td.textContent || "").replace(/\s+/g, " ").trim()),
          };
        });
    }).catch(() => []);
    for (const r of rows) {
      if (rowFilter && !rowFilter(r.text)) continue;
      const mapped = mapRow ? mapRow(r.text, r.vals, r.tds) : { text: r.text, inputs: r.vals };
      if (!mapped) continue;
      mapped.hasImg = r.img;
      // ★ 去重 key：映射成功用维度 key；映射失败时用「td 内容 + 输入值」签名
      //   原来用 r.text.slice(0,80) → 合并单元格的相邻行 text 相同 → 被误去重（3 维实测 8 行只剩 4）
      const _sig = Array.isArray(r.tds) && r.tds.length ? r.tds.join("\u00a7") + "##" + (r.vals || []).join("\u00a7") : "";
      const key = mapped.key || _sig || r.text.slice(0, 80);
      if (!seen.has(key)) seen.set(key, mapped);
      else {
        const prev = seen.get(key);
        seen.set(key, { ...prev, ...mapped, inputs: mapped.inputs?.length ? mapped.inputs : prev.inputs, hasImg: r.img == null ? prev.hasImg : r.img });
      }
    }
    }
    if (expectedRows > 0 && seen.size >= expectedRows) break;
  }
  return { meta, rows: [...seen.values()], count: seen.size };
}

/**
 * 填 SKU 行（插件同算法：滚动窗口 + sticky 映射 + native setter 写值 + 逐行读回比对）
 * 返回 { writes, covered, ok, img, stockSum, bad, expected }
 */
export async function fillSkuRowsAndVerify(page, P, { rounds = 2, step = 160, pauseMs = 120 } = {}) {
  const dimNames = P.dimensions || [];
  const skus = P.skus || [];
  // ★ 单规格（只有 1 个维度）时 key 不带第二维
  const KEY_OF = (s2) =>
    dimNames.length > 1
      ? `${s2[dimNames[0]]}|${s2[dimNames[1]]}`
      : String(s2[dimNames[0]] ?? "");
  const wantMap = new Map(skus.map((s2) => [KEY_OF(s2), s2]));
  const D0 = [...new Set(skus.map((s2) => String(s2[dimNames[0]] ?? "")))];
  const D1 = [...new Set(skus.map((s2) => String(s2[dimNames[1]] ?? "")))];
  const tok = (v) => { const x = String(v ?? ""); const i = x.search(/[*（(【\[]/); return i > 0 ? x.slice(0, i) : x; };
  const T1 = D1.map(tok);
  const expected = skus.reduce((a, s2) => a + (Number(s2.stock) || 0), 0);
  const norm = (x) => { const y = Number(String(x ?? "").trim()); return Number.isFinite(y) ? y.toFixed(4) : String(x ?? "").trim(); };

  const meta = await page.evaluate(() => {
    const sc = (() => {
      let c = [...document.querySelectorAll("*")].filter((e) => e.querySelector && e.querySelector("tbody tr") && e.scrollHeight > e.clientHeight + 20 && /^(scroll|auto)$/.test(getComputedStyle(e).overflowY));
      if (!c.length) c = [...document.querySelectorAll("*")].filter((e) => e.tagName !== "HTML" && e.tagName !== "BODY" && e.scrollHeight > e.clientHeight + 40 && e.querySelector && e.querySelector("tbody tr"));
      return c;
    })();
    let n = document.querySelector("tbody tr")?.parentElement;
    while (n && n !== document.body) { if (n.scrollHeight > n.clientHeight + 20) sc.push(n); n = n.parentElement; }
    const all = [...new Set(sc)];
    return { maxSh: Math.max(3000, ...all.map((e) => e.scrollHeight)) };
  });

  const scrollAll = async (st) => {
    await page.evaluate((pos) => {
      const sc = (() => {
        let c = [...document.querySelectorAll("*")].filter((e) => e.querySelector && e.querySelector("tbody tr") && e.scrollHeight > e.clientHeight + 20 && /^(scroll|auto)$/.test(getComputedStyle(e).overflowY));
        if (!c.length) c = [...document.querySelectorAll("*")].filter((e) => e.tagName !== "HTML" && e.tagName !== "BODY" && e.scrollHeight > e.clientHeight + 40 && e.querySelector && e.querySelector("tbody tr"));
        return c;
      })();
      let n = document.querySelector("tbody tr")?.parentElement;
      while (n && n !== document.body) { if (n.scrollHeight > n.clientHeight + 20) sc.push(n); n = n.parentElement; }
      [...new Set(sc)].forEach((e) => { try { e.scrollTop = pos; } catch (_) {} });
      window.scrollTo(0, pos);
    }, st).catch(() => {});
  };

  // 读当前窗口内所有行的文本 + 4 个输入框的「当前值」（不写，避免压死渲染器）
  const readWindow = async () =>
    page.evaluate(() => {
      return [...document.querySelectorAll("tbody tr")].filter((tr) => !tr.closest("[data-dsh-chart]")).map((tr, i) => {
        const inputs = [...tr.querySelectorAll('input[placeholder="请输入"]')].filter((e) => e.offsetParent).slice(0, 4);
        return {
          i,
          text: (tr.textContent || "").replace(/\s+/g, " ").trim(),
          has4: inputs.length === 4,
          vals: inputs.map((e) => e.value),
        };
      });
    }).catch(() => []);

  // 只写一行的 4 个值（单个短 evaluate，失败不影响其他行）
  const writeRow = async (rowIndex, values) =>
    page.evaluate(
      ({ ri, vals }) => {
        const tr = document.querySelectorAll("tbody tr")[ri];
        if (!tr) return 0;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
        const inputs = [...tr.querySelectorAll('input[placeholder="请输入"]')].filter((e) => e.offsetParent).slice(0, 4);
        if (inputs.length !== 4) return 0;
        let w = 0;
        for (let k = 0; k < 4; k++) {
          if (String(inputs[k].value) === String(vals[k])) continue;
          setter.call(inputs[k], String(vals[k]));
          inputs[k].dispatchEvent(new Event("input", { bubbles: true }));
          inputs[k].dispatchEvent(new Event("change", { bubbles: true }));
          w++;
        }
        return w;
      },
      { ri: rowIndex, vals: values }
    ).catch(() => 0);

  let last = { writes: 0, covered: 0, ok: 0, img: 0, stockSum: 0, bad: [] };

  for (let round = 1; round <= rounds; round++) {
    const seen = new Map();
    let writes = 0;
    let sticky = "";
    const domRows = await page.evaluate(() => [...document.querySelectorAll("tbody tr")].filter((tr) => !tr.closest("[data-dsh-chart]")).filter((t) => t.offsetParent).length);
    const plain = domRows >= skus.length;
    const maxSh = plain ? 0 : meta.maxSh + 600;
    const adapt = Math.max(step, Math.ceil(maxSh / 36));

    for (let st = 0; st <= maxSh; st += adapt) {
      if (!plain) { await scrollAll(st); await sleep(pauseMs); }
      const rows = await readWindow();
      for (const r of rows) {
        if (!r.has4) continue;
        // sticky 推导维度
        for (const v of D0) if (r.text.includes(v)) { sticky = v; break; }
        let d1 = "";
        for (let i = 0; i < D1.length; i++) if (r.text.includes(D1[i])) { d1 = D1[i]; break; }
        if (!d1) for (let i = 0; i < D1.length; i++) {
          const tk = T1[i];
          if (!tk || tk === D1[i]) continue;
          if (T1.filter((x) => x === tk).length > 1) continue;
          if (r.text.includes(tk)) { d1 = D1[i]; break; }
        }
        if (!sticky || !d1) continue;
        const key = sticky + "|" + d1;
        const w = wantMap.get(key);
        if (!w) continue;
        const vals = [String(w.stock), String(w.group_price), String(w.single_price), String(w.code)];
        // 值已正确则跳过写
        const same = norm(r.vals[0]) === norm(vals[0]) && norm(r.vals[1]) === norm(vals[1]) && norm(r.vals[2]) === norm(vals[2]) && String(r.vals[3]) === String(vals[3]);
        let valsNow = r.vals;
        if (!same) {
          const n = await writeRow(r.i, vals);
          writes += n || 0;
          if (!n) {
            await sleep(300);
            writes += (await writeRow(r.i, vals)) || 0;
          }
          await sleep(250); // 留出渲染间隙
          // 写后立刻重新读该行真实值，避免用旧快照做核对（否则会误报少一行）
          valsNow = await page.evaluate((ri) => {
            const tr = document.querySelectorAll("tbody tr")[ri];
            if (!tr) return [];
            return [...tr.querySelectorAll('input[placeholder="请输入"]')].filter((e) => e.offsetParent).slice(0, 4).map((e) => e.value);
          }, r.i).catch(() => r.vals);
        }
        const cell = await page.evaluate((ri) => {
          const tr = document.querySelectorAll("tbody tr")[ri];
          if (!tr) return false;
          const td = (() => {
      const c0 = tr.querySelector("td.sku-preview-cell");
      if (c0) return c0;
      const hr = [...document.querySelectorAll("tr")].find((r) => /预览图/.test(r.innerText || "") && /库存/.test(r.innerText || ""));
      if (!hr) return null;
      const idx = [...hr.children].findIndex((c) => /预览图/.test(c.innerText || ""));
      return idx >= 0 && tr.children[idx] ? tr.children[idx] : null;
    })();
          return !!(tr.querySelector("img") || (td && [...td.querySelectorAll("*")].some((e) => /pfs\.pinduoduo|pddpic/.test(getComputedStyle(e).backgroundImage))));
        }, r.i).catch(() => false);
        const prev = seen.get(key);
        seen.set(key, { vals: valsNow && valsNow.length === 4 ? valsNow : r.vals, img: cell || (prev ? prev.img : false) });
      }
      if (plain) break;
    }

    let ok = 0;
    let img = 0;
    const bad = [];
    for (const [k, g] of seen) {
      const w = wantMap.get(k);
      if (!w) { bad.push(k); continue; }
      const same = norm(g.vals[0]) === norm(w.stock) && norm(g.vals[1]) === norm(w.group_price) && norm(g.vals[2]) === norm(w.single_price) && String(g.vals[3]) === String(w.code);
      if (same) ok++; else bad.push(k);
      if (g.img) img++;
    }
    const stockSum = [...seen.values()].reduce((x, y) => x + (Number(y.vals[0]) || 0), 0);
    last = { writes, covered: seen.size, ok, img, bad: bad.slice(0, 6), stockSum, rounds: round };
    // 仍有没写对的行 → 再扫一遍（最多 rounds 遍），直到整轮零写入
    if (writes === 0 && ok === wantMap.size) break;
    if (writes === 0 && round >= rounds) break;
  }
  return { ...last, expected };
}

// ─────────────────────────── ⑧ 预览图 ───────────────────────────

/** 跨滚动窗口正向核验预览图（与插件 countPreviewCells 同语义，缩略图可能是 background-image） */
export async function countPreviewCells(page, P) {
  const DIMS = (P && P.dimensions) || [];
  const SKUS = (P && P.skus) || [];
  const skuByKey = {};
  // ★ 单维时行键只取第一维；且不做 Sticky 映射（两维映射在单维表会返回 null → 整行被丢 → total=0）
  for (const s2 of SKUS) {
    // ★ N 维（3 维时必须是 颜色|厚度|尺寸，写死两维会让一半 SKU 匹配不上 → ⑧ total 偏少）
    const k = DIMS.map((d) => String(s2[d] ?? "")).join("|");
    skuByKey[k] = s2;
  }
  const map = SKUS.length && DIMS.length > 1 ? makeStickyMapRow(DIMS, skuByKey) : null;
  const scanned = await readAllSkuRows(page, {
    mapRow: map ? (t, v, tds) => map.map(t, v, tds) : null,
    step: 200,
    pauseMs: 160,
    expectedRows: SKUS.length,
  });
  const withImg = scanned.rows.filter((r) => r.hasImg).length;
  const missing = scanned.rows.filter((r) => !r.hasImg).map((r) => r.key || r.text.slice(0, 40));
  return { total: scanned.count, withImg, missing };
}

/**
 * 补缺的 SKU 预览图（插件同算法）：跨滚动窗口 → 行文本 sticky 映射 → 行内隐藏 file input 直接上传
 * → 轮询该行出现缩略图；失败行回报（不再打开图片空间）。
 */
/**
 * 补 SKU 预览图 —— **严格照抄插件 pdd_flow.js uploadMissingPreviews 的结构**：
 *  · 3 遍 × 步长 110 滚动窗口；每遍 sticky.reset()
 *  · 每行「现取」DOM 元素（用 data-row 标记，模拟 Playwright locator 的每次重解析）
 *  · hasImg 判据 = tr.querySelector('img') || tr.querySelector('[style*="background-image"]')（属性法，不读 computedStyle）
 *  · 上传：行内 input[type=file] 直接 setInputFiles；失败退回点「本地上传」走 filechooser
 */
export async function uploadMissingPreviews(page, P, { colorToFile = {}, previewByCode = {} } = {}) {
  const dimNames = P.dimensions || [];
  const skus = P.skus || [];
  const byDim = {};
  for (const s2 of skus) {
    for (const d of dimNames) {
      const v = String(s2[d] ?? "");
      if (v && !byDim[v] && s2.preview) byDim[v] = s2.preview;
    }
  }
  const skuByKey = {};
  // ★ 单维时行键只取第一维（与填值/校验保持一致）
  const _pk = (s2) => (dimNames.length > 1 ? `${s2[dimNames[0]]}|${s2[dimNames[1]]}` : String(s2[dimNames[0]] ?? ""));
  for (const s2 of skus) skuByKey[_pk(s2)] = s2;
  const sticky = makeStickyMapRow(dimNames, skuByKey);
  const dimVals = skus.flatMap((s2) => dimNames.map((d) => String(s2[d] ?? ""))).filter(Boolean);
  const rowFilter = (text) => dimVals.some((v) => text.includes(v));

  let touched = 0;
  let _pendingUpload = 0;   // ★ v1.4.6：已提交上传的数量（用于每 8 张留缓冲）
  const failed = [];
  const _uploadedRows = [];   // ★ v1.4.6：待统一校验的行
  const meta = await getScrollMeta(page);

  for (let pass = 0; pass < 3; pass++) {
    let touchedThisPass = 0;
    sticky.reset();
    const m2 = pass === 0 ? meta : await getScrollMeta(page).catch(() => meta);
    const maxSh = (m2.scrollHeight || 4000) + 500;
    for (let st = 0; st <= maxSh; st += 110) {
      await scrollTopTo(page, st, m2.depth);
      await sleep(50);

      // ★★ v1.4.6（用户质疑「预览图每张 1.4s」后修正）：
      //   原来每轮对**每一行**都单独 evaluate（n 行 × ~80 轮 = 2500+ 次 IPC），
      //   这才是 202s 的真正原因 —— **不是上传慢，是跨进程问了 4000 次**。
      //   现在：一次 evaluate 拿到该窗口**所有行**的信息（同时打标记）。
      const _rows = await page.evaluate(() => {
        const trs = [...document.querySelectorAll("tbody tr")].filter((tr) => !tr.closest("[data-dsh-chart]")).filter((t) => t.offsetParent);
        // 表头行只查一次（原来每行都重新 find 一遍！）
        const hr = [...document.querySelectorAll("tr")].find((r) => /预览图/.test(r.innerText || "") && /库存/.test(r.innerText || ""));
        const prevCol = hr ? [...hr.children].findIndex((c) => /预览图/.test(c.innerText || "")) : -1;
        const hasPreviewImg = (tr) => {
          const cell = (() => {
            const c0 = tr.querySelector("td.sku-preview-cell");
            if (c0) return c0;
            return prevCol >= 0 && tr.children[prevCol] ? tr.children[prevCol] : null;
          })();
          if (!cell) return false;
          if ([...cell.querySelectorAll("img")].some((i) => /pfs\.pinduoduo|pddpic/i.test(i.getAttribute("src") || ""))) return true;
          // 只查有背景的元素，不遍历整个子树的 getComputedStyle
          for (const el of [cell, ...cell.querySelectorAll("span, div, i")]) {
            const st = el.getAttribute && (el.getAttribute("style") || "");
            if (/pfs\.pinduoduo|pddpic/i.test(st)) return true;
            const bg = getComputedStyle(el).backgroundImage || "";
            if (/pfs\.pinduoduo|pddpic/i.test(bg)) return true;
          }
          return false;
        };
        const out = [];
        for (let idx = 0; idx < trs.length; idx++) {
          const tr = trs[idx];
          tr.setAttribute("data-row", "r" + idx);
          const f = tr.querySelector('input[type=file]');
          if (f) f.setAttribute("data-ego", "in" + idx);
          out.push({
            idx,
            text: (tr.textContent || "").replace(/\s+/g, " ").trim(),
            hasImg: hasPreviewImg(tr),
            hasInput: !!f,
            sel: f ? 'css:input[data-ego="in' + idx + '"]' : null,
          });
        }
        return out;
      }).catch(() => []);
      for (const row of _rows) {
        const i = row.idx;
        if (!row) continue;
        if (!rowFilter(row.text)) continue;
        const mapped = sticky.map(row.text, []);
        if (!mapped) continue;
        if (row.hasImg) continue;

        const sku = mapped.sku;
        const key0 = String((sku && sku[dimNames[0]]) ?? "");
        const file = (sku && (previewByCode[sku.code] || sku.preview)) ||
          byDim[key0] ||
          colorToFile[key0] || null;
        if (!file) { failed.push({ key: mapped.key, reason: "no_file" }); continue; }

        let uploaded = false;
        if (row.hasInput) {
          // ★★ v1.4.7（回滚）：**必须逐张等校验**。
          //   尝试过「先全传完再统一校验」→ 实测 144 张里 **丢了 16 张**
          //   （平台处理图片是串行的，提交太快会被丢）。所以 1.26s/张 是必要的。
          //   保留的优化：上面「批量拿行信息」（将 2560 次 evaluate 降到 ~80 次，省 ~21s）。
          await page.setInputFiles(row.sel, [file]).catch(() => {});
          for (let k = 0; k < 4; k++) {
            await sleep(250);
            const st2 = await page.evaluate((idx) => {
              const tr = document.querySelector('[data-row="r' + idx + '"]');
              if (!tr) return null;
              const c0 = tr.querySelector("td.sku-preview-cell");
              let cell = c0;
              if (!cell) {
                const hr = [...document.querySelectorAll("tr")].find((r) => /预览图/.test(r.innerText || "") && /库存/.test(r.innerText || ""));
                if (!hr) return false;
                const ci = [...hr.children].findIndex((c) => /预览图/.test(c.innerText || ""));
                cell = ci >= 0 && tr.children[ci] ? tr.children[ci] : null;
              }
              if (!cell) return false;
              if ([...cell.querySelectorAll("img")].some((i) => /pfs\.pinduoduo|pddpic/i.test(i.getAttribute("src") || ""))) return true;
              for (const el of [cell, ...cell.querySelectorAll("span, div, i")]) {
                const st = el.getAttribute && (el.getAttribute("style") || "");
                if (/pfs\.pinduoduo|pddpic/i.test(st)) return true;
                if (/pfs\.pinduoduo|pddpic/i.test(getComputedStyle(el).backgroundImage || "")) return true;
              }
              return false;
            }, i).catch(() => null);
            if (st2 === true) { uploaded = true; break; }
            if (st2 === null) break;
          }
        }

        // ③ 兜底：点该行「本地上传」走 filechooser（插件同款 fallback）
        if (!uploaded) {
          const upPos = await page.evaluate((idx) => {
            const trs = [...document.querySelectorAll("tbody tr")].filter((tr) => !tr.closest("[data-dsh-chart]")).filter((t) => t.offsetParent);
            const tr = trs[idx];
            if (!tr) return null;
            const hit = [...tr.querySelectorAll("*")].find(
              (e) => e.offsetParent && !e.children.length && (e.textContent || "").trim() === "本地上传"
            );
            if (!hit) return null;
            hit.scrollIntoView({ block: "center" });
            const r = hit.getBoundingClientRect();
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          }, i).catch(() => null);
          if (upPos) {
            try {
              const cp = page.waitForFileChooser({ timeout: 6000 });
              await page.mouse.click(upPos.x, upPos.y, { label: "preview local upload" });
              const ch = await cp;
              await ch.setFiles([file]);
              await sleep(600);
              const ok = await page.evaluate((idx) => {
                const trs = [...document.querySelectorAll("tbody tr")].filter((tr) => !tr.closest("[data-dsh-chart]")).filter((t) => t.offsetParent);
                const tr = trs[idx];
                return (() => {
  const cell = tr ? ((() => {
      const c0 = tr.querySelector("td.sku-preview-cell");
      if (c0) return c0;
      const hr = [...document.querySelectorAll("tr")].find((r) => /预览图/.test(r.innerText || "") && /库存/.test(r.innerText || ""));
      if (!hr) return null;
      const idx = [...hr.children].findIndex((c) => /预览图/.test(c.innerText || ""));
      return idx >= 0 && tr.children[idx] ? tr.children[idx] : null;
    })()) : null;
  if (!cell) return false;
  if ([...cell.querySelectorAll("img")].some((i) => /pfs\.pinduoduo|pddpic/i.test(i.getAttribute("src") || ""))) return true;
  for (const el of [cell, ...cell.querySelectorAll("*")]) {
    const bg = (getComputedStyle(el).backgroundImage || "") + " " + (el.getAttribute && (el.getAttribute("style") || ""));
    if (/pfs\.pinduoduo|pddpic/i.test(bg)) return true;
  }
  return false;
})();
              }, i).catch(() => false);
              if (ok) uploaded = true;
            } catch (e) {}
          }
        }

        if (uploaded) { touched++; touchedThisPass++; }
        else failed.push({ key: mapped.key, reason: "upload_no_effect", pass: pass + 1, st });
      }
      if (touched >= skus.length) break;
    }
    if (touchedThisPass === 0) break;
  }

  const fin = await countPreviewCells(page, P);
  // ★ B20-观感：原来 `failed` 记的是「**某一轮**上传没生效」，后面几轮很可能已经补上了
  //   → 会出现 "withImg:50/50 但 failed:[2 条]" 的矛盾日志。
  //   现在拆开：`retried` = 重试过的（不代表失败）；`failed` = **只有最终仍缺图**才非空
  const _stillMissing = fin.missing.length > 0;
  return {
    ok: !_stillMissing,
    touched,
    total: fin.total,
    withImg: fin.withImg,
    missing: fin.missing.length,
    retried: failed.slice(0, 8),                       // 重试记录（不一定失败）
    failed: _stillMissing ? failed.slice(0, 8) : [],   // 真失败才有
  };
}

// ─────────────────────────── 图区状态/清空（插件同实现）───────────────────────────

/** 包装标签图计数（先把左侧发布助手面板从副本剔除，否则会误匹配到轮播图的 10/10） */
export async function packagingLabelState(page) {
  return page.evaluate(() => {
    const clone = document.body.cloneNode(true);
    clone.querySelectorAll("[class*=guide], [class*=fix-nav]").forEach((e) => e.remove());
    const t = (clone.innerText || "").replace(/\s+/g, " ");
    const m = t.match(/包装标签图[\s\S]{0,200}?已上传\s*(\d+)\s*\/\s*(\d+)\s*张?/);
    return m ? { uploaded: Number(m[1]), total: Number(m[2]) } : null;
  });
}

/** 主图/轮播区计数（认旧版「已上传N/10张」与新版「上传图片 (N/10)」两套文案） */
export async function mainImagesState(page) {
  return page.evaluate(() => {
    const t = document.body.innerText || "";
    const m = t.match(/(?:商品轮播图|商品主图)[\s\S]{0,240}?(?:已上传\s*(\d+)\s*\/\s*(\d+)\s*张?|上传图片\s*\(\s*(\d+)\s*\/\s*(\d+)\s*\))/);
    if (!m) return null;
    return m[1] != null ? { uploaded: Number(m[1]), total: Number(m[2]) } : { uploaded: Number(m[3]), total: Number(m[4]) };
  });
}

/** 清空某个图区（包装标签图等）：hover 每张缩略图 → 点删除图标，直到计数为 0 */
export async function clearZone(page, zoneName, capacity = 10) {
  let guard = 0;
  let removed = 0;
  while (guard++ < capacity + 4) {
    const st = await page.evaluate((zone) => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const vis = (e) => !!(e && e.offsetParent);
      const clone = document.body.cloneNode(true);
      clone.querySelectorAll("[class*=guide], [class*=fix-nav]").forEach((e) => e.remove());
      const t = (clone.innerText || "").replace(/\s+/g, " ");
      const m = t.match(new RegExp(zone + "[\\s\\S]{0,200}?已上传\\s*(\\d+)\\s*/\\s*\\d+"));
      const uploaded = m ? Number(m[1]) : null;
      // 找到该区的删除图标坐标
      const lab = [...document.querySelectorAll("*")].find((e) => vis(e) && !e.children.length && norm(e.textContent) === zone);
      let pos = null;
      if (lab) {
        let node = lab, box = null;
        for (let i = 0; i < 6 && node; i++) {
          node = node.parentElement;
          if (!node) break;
          if (node.querySelector('input[type=file]')) { box = node; break; }
        }
        if (box) {
          const del = [...box.querySelectorAll("*")].find(
            (e) => /delete|close/i.test(String(e.className || "")) && (e.offsetParent || e.getBoundingClientRect().width > 0)
          );
          if (del) {
            del.scrollIntoView({ block: "center" });
            const r = del.getBoundingClientRect();
            pos = { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          }
        }
      }
      return { uploaded, pos };
    }, zoneName);
    if (st.uploaded === null || st.uploaded === 0) break;
    if (!st.pos) {
      // 兜底：hover 第一张再找删除
      const hover = await page.evaluate((zone) => {
        const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
        const vis = (e) => !!(e && e.offsetParent);
        const lab = [...document.querySelectorAll("*")].find((e) => vis(e) && !e.children.length && norm(e.textContent) === zone);
        if (!lab) return null;
        let node = lab, box = null;
        for (let i = 0; i < 6 && node; i++) {
          node = node.parentElement;
          if (!node) break;
          if (node.querySelector('input[type=file]')) { box = node; break; }
        }
        if (!box) return null;
        const thumb = [...box.querySelectorAll("img")].find(vis);
        if (!thumb) return null;
        const r = thumb.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      }, zoneName);
      if (!hover) break;
      await page.mouse.move(hover.x, hover.y, { label: "hover zone thumb" });
      await sleep(700);
      const del2 = await page.evaluate((zone) => {
        const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
        const vis = (e) => !!(e && e.offsetParent);
        const lab = [...document.querySelectorAll("*")].find((e) => vis(e) && !e.children.length && norm(e.textContent) === zone);
        if (!lab) return null;
        let node = lab, box = null;
        for (let i = 0; i < 6 && node; i++) {
          node = node.parentElement;
          if (!node) break;
          if (node.querySelector('input[type=file]')) { box = node; break; }
        }
        if (!box) return null;
        const d = [...box.querySelectorAll("*")].find((e) => /delete|close/i.test(String(e.className || "")) && (e.offsetParent || e.getBoundingClientRect().width > 0));
        if (!d) return null;
        const r = d.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      }, zoneName);
      if (!del2) break;
      await page.mouse.click(del2.x, del2.y, { label: "delete zone img" });
    } else {
      await page.mouse.click(st.pos.x, st.pos.y, { label: "delete zone img" });
    }
    await sleep(1400);
    removed++;
  }
  const fin = await packagingLabelState(page);
  return { removed, state: fin };
}

// ─────────────────────────── ⑨ 参考价 ───────────────────────────

export async function setRefPrice(page, val) {
  // 该表单的参考价输入框没有可用的「商品参考价」文本叶子（实测 label 命中 0），
  // 稳定特征是 placeholder「应大于商品最大单买价」→ 写与读都用它。
  const locate = () =>
    page.evaluate(() => {
      const vis = (e) => !!(e && e.offsetParent);
      const inp = [...document.querySelectorAll("input")].find((i) => vis(i) && /应大于商品最大单买价/.test(i.placeholder || ""));
      if (!inp) return null;
      inp.scrollIntoView({ block: "center" });
      const r = inp.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });

  const pos = await locate();
  if (!pos) return { ok: false, reason: "input_not_found" };
  await page.mouse.click(pos.x, pos.y, { label: "ref price" });
  await sleep(200);
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  await page.keyboard.insertText(String(val));
  await page.keyboard.press("Tab");
  await sleep(1000);

  const back = await page.evaluate(() => {
    const vis = (e) => !!(e && e.offsetParent);
    const inp = [...document.querySelectorAll("input")].find((i) => vis(i) && /应大于商品最大单买价/.test(i.placeholder || ""));
    return inp ? inp.value : null;
  });
  return { ok: back === String(val), value: back };
}

export async function validateForm(page, P, { builtDims } = {}) {
  // ── 先跨滚动窗口读全表（虚拟列表必须这样读，否则只有可见行）──
  const DIMS0 = P.dimensions || [];
  const SKUS0 = P.skus || [];
  const skuByKey0 = {};
  // ★ N 维 key（3 维时必须是 颜色|厚度|尺寸，写死两维会让一半 SKU 匹配不上）
  const _vk = (s2) => DIMS0.map((d) => String(s2[d] ?? "")).join("|");
for (const s2 of SKUS0) skuByKey0[_vk(s2)] = s2;
  let scanned = { rows: [], count: 0 };
  if (SKUS0.length) {
    const stickyMap = makeStickyMapRow(DIMS0, skuByKey0);
    scanned = await readAllSkuRows(page, { mapRow: (t, v, tds) => stickyMap.map(t, v, tds), step: 200, pauseMs: 150, expectedRows: SKUS0.length }).catch(() => scanned);
  }
  const pkg = await packagingLabelState(page).catch(() => null);

  const raw = await page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const vis = (e) => !!(e && e.offsetParent);
    const t = norm(document.body.innerText);
    const inp = [...document.querySelectorAll("input")];

    const props = {};
    for (const n of [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter(vis)) {
      const lab = norm(n.querySelector("label")?.innerText || "").replace(/^重要\s*/, "");
      // ★★ 出包报告4（连带修）：**复合属性要把全部 input 拼起来**
      //   原来只取第一个 → 尺寸{"长":"1000","宽":"100","厚":"11"} 读回只有 "1000"
      //   → attr_尺寸 误报「缺 100/11」
      const _inps = [...n.querySelectorAll("input")]
        .filter(vis)
        .filter((e) => e.type !== "checkbox" && e.type !== "radio" && e.type !== "file");
      const sv = norm([...n.querySelectorAll('[class*="selectValue"]')].map((e) => e.innerText).join(" "));
      const _ivals = _inps.map((e) => String(e.value || "").trim()).filter(Boolean);
      props[lab] = _ivals.length > 1 ? _ivals.join(" ") : _ivals[0] || sv || "";
    }

    const isTypeInput = (i) => i.placeholder === "规格类型1" || i.placeholder === "规格类型2";
    const isValueInput = (e) => {
      const ph = String(e.placeholder || '').trim();
      if (ph === '请输入规格值' || ph === '请输入规格名称') return true;
      if (!ph.startsWith('自定义')) return false;
      const _tn1 = [...document.querySelectorAll('input')].find((x) => x.placeholder === '规格类型1');
      const _tn2 = [...document.querySelectorAll('input')].find((x) => x.placeholder === '规格类型2');
      const _TYPE_NAMES = [(_tn1 && _tn1.value) || '', (_tn2 && _tn2.value) || ''].map((x) => String(x || '').trim()).filter(Boolean);
      return _TYPE_NAMES.includes(ph.slice(3));
    };
    const all = [...document.querySelectorAll("input")].filter((i) => i.offsetParent && (isTypeInput(i) || isValueInput(i)));
    const t2 = all.find((e) => e.placeholder === "规格类型2");
    const t2i = t2 ? all.indexOf(t2) : -1;
    const chips = all.filter(isValueInput);
    const dim1 = chips.filter((c) => !(t2i >= 0 && all.indexOf(c) > t2i)).map((c) => c.value).filter(Boolean);
    const dim2 = chips.filter((c) => t2i >= 0 && all.indexOf(c) > t2i).map((c) => c.value).filter(Boolean);

    const trs = [...document.querySelectorAll("tbody tr")].filter((tr) => !tr.closest("[data-dsh-chart]")).filter(vis);
    const rows = trs.map((tr) => {
      const vals = [...tr.querySelectorAll("input")].filter((i) => i.type !== "file").map((i) => i.value);
      const td = (() => {
        const c0 = [...tr.querySelectorAll("td")].find((x) => /sku-preview-cell/.test(String(x.className)));
        if (c0) return c0;
        const hr = [...document.querySelectorAll("tr")].find((r) => /预览图/.test(r.innerText || "") && /库存/.test(r.innerText || ""));
        if (!hr) return null;
        const idx = [...hr.children].findIndex((c) => /预览图/.test(c.innerText || ""));
        return idx >= 0 ? tr.children[idx] : null;
      })();
      const thumb = td ? [...td.querySelectorAll("*")].some((e) => /(pfs\.pinduoduo\.com|pddpic|mms-goods-image)/.test(getComputedStyle(e).backgroundImage)) : false;
      return { vals: vals.slice(0, 4), thumb };
    });

    // 商品视频：排除左侧发布助手，找有 file input 的那个区；有封面/删除即视为已上传
    const inSidePanel = (el) => {
      let n = el;
      for (let i = 0; i < 12 && n; i++) {
        if (/fix-nav|发布助手|guide/.test(String(n.className || ""))) return true;
        n = n.parentElement;
      }
      return false;
    };
    let videoDone = false;
    let videoInfo = null;
    {
      const labs = [...document.querySelectorAll("*")].filter(
        (e) => vis(e) && !e.children.length && norm(e.textContent) === "商品视频" && !inSidePanel(e)
      );
      for (const lab of labs) {
        let node = lab, box = null;
        for (let i = 0; i < 5 && node; i++) {
          node = node.parentElement;
          if (!node) break;
          if (node.querySelector('input[type=file]')) { box = node; break; }
        }
        if (!box) continue;
        const t2 = norm(box.textContent);
        const imgs = [...box.querySelectorAll("img")].filter(vis).length;
        const del = [...box.querySelectorAll("*")].filter(
          (e) => /delete|close/i.test(String(e.className || "")) && (e.offsetParent || e.getBoundingClientRect().width > 0)
        ).length;
        const placeholder = [...box.querySelectorAll("*")].some(
          (e) => vis(e) && !e.children.length && norm(e.textContent) === "上传视频"
        );
        const hasError = /上传错误|上传失败/.test(t2);
        // 已上传 或 （占位且无错误 → 未上传但可选）都算 pass；有上传错误才算 fail
        videoDone = (del > 0 || (imgs > 0 && !placeholder)) || (placeholder && !hasError);
        videoInfo = { imgs, del, placeholder, hasError, text: t2.slice(0, 60) };
        break;
      }
    }

    // 白底图：素材格（goods-basic-materials-wrapper-v2）出现 pfs/pddpic 缩略图即视为已上传
    let whiteBgDone = false;
    let whiteBgInfo = null;
    {
      const wrapper = [...document.querySelectorAll(".goods-basic-materials-wrapper-v2")].find(vis);
      if (wrapper) {
        const imgs = [...wrapper.querySelectorAll("img")].filter(vis).length;
        const bgs = [...wrapper.querySelectorAll("*")]
          .map((e) => getComputedStyle(e).backgroundImage)
          .filter((x) => x && x !== "none" && /pfs\.pinduoduo|pddpic/.test(x)).length;
        whiteBgDone = imgs + bgs > 0;
        whiteBgInfo = { imgs, bgs };
      }
    }

    const counters = [];
    const re = /([^\n]{0,18}?)(?:已上传\s*(\d+)\s*\/\s*(\d+)\s*张?|上传图片\s*\(\s*(\d+)\s*\/\s*(\d+)\s*\))/g;
    let m;
    while ((m = re.exec(t))) counters.push({ ctx: norm(m[1]).slice(-16), up: Number(m[2] ?? m[4]), total: Number(m[3] ?? m[5]) });

    return {
      title: (inp.find((i) => /商品标题/.test(i.placeholder || "")) || {}).value || null,
      category: (t.match(/商品分类\s*([\s\S]{0,50})/) || [])[1] || null,
      brand: (inp.find((i) => /品牌名称/.test(i.placeholder || "")) || {}).value || null,
      props,
      type1: (all.find((e) => e.placeholder === "规格类型1") || {}).value || null,
      type2: t2 ? t2.value : null,
      dim1,
      dim2,
      rows: rows.length,
      rowFilled: rows.filter((r) => r.vals.every((x) => (x || "").trim())).length,
      rowThumbs: rows.filter((r) => r.thumb).length,
      ref: (inp.find((i) => /应大于商品最大单买价/.test(i.placeholder || "")) || {}).value || null,
      counters,
      price: (t.match(/拼单价\s*([\d.]+(?:\s*～\s*[\d.]+)?\s*元)/) || [])[1] || null,
      videoDone,
      videoInfo,
      whiteBgDone,
      whiteBgInfo,
      errs: (t.match(/错误（(\d+)）/) || [])[1] || null,
      // ★ L6（报告 2026-12-05：动态必填）：采集**具体错误文案**
      //   面膜的「是否为特殊用途化妆品」是填了批文后才出现的必填项，跟踪时不存在
      errTexts: (() => {
        const out = [];
        // ① 「XX 不能为空」（动态必填，跟踪里可能没有）
        const re = /([*\u2605]?[\u4e00-\u9fa5A-Za-z0-9_\/\u3010\u3011\(\)（）]{1,24})\s*\u4e0d\u80fd\u4e3a\u7a7a/g;
        let m;
        while ((m = re.exec(t)) && out.length < 8) {
          const v = m[1].replace(/^[*\u2605\s]+/, '').trim();
          if (v && !out.includes(v)) out.push(v);
        }
        // ② 其他校验红字（★ 出包报告4 连带修）
        //   实测：「参考价不得高于最高规格单买价的5倍：239元」
        //   原来只抠「不能为空」→ errTexts 为空，只报「错误（1）」，人工只能去截图
        // ★ 边界用「。；;」：不能用\n（t 已经 norm 掉了换行，会把整段抽进来）
        const re2 = /([^。；;]{0,22}(?:不得高于|不得低于|不能超过|不能低于|超出限制|不符合要求|格式不正确)[^。；;]{0,30})/g;
        while ((m = re2.exec(t)) && out.length < 8) {
          const v = String(m[0] || '').replace(/\s+/g, ' ').trim().slice(0, 70);
          if (v && !out.some((x) => x.includes(v) || v.includes(x))) out.push(v);
        }
        return out;
      })(),
      colorCatCount: [...document.querySelectorAll("input")].filter((i) => i.offsetParent && i.placeholder === "选择或输入主色" && (i.value || "").trim()).length,
    };
  });

  const checks = [];
  const add = (name, status, value) => checks.push({ name, status, value });
  const DIMS = P.dimensions || [];
  const SKUS = P.skus || [];

  add("title", raw.title === P.title ? "pass" : "fail", raw.title);
  add("category", (raw.category || "").includes(String(P.category || "").split(">").pop().trim()) ? "pass" : "fail", raw.category);
  // ★ B19：平台选「无品牌」后落地为「无品牌/无注册商标」 → 判定要归一化（去掉 "/..." 说明）
  const _brandNorm = (x) => String(x || "").split("/")[0].replace(/\s+/g, "").trim();
  add(
    "brand",
    _brandNorm(raw.brand) === _brandNorm(P.brand) ? "pass" : "fail",
    raw.brand + (_brandNorm(raw.brand) === _brandNorm(P.brand) ? "" : " 期望:" + String(P.brand || "")),
  );
  for (const [k, arr] of Object.entries(P.attributes || {})) {
    // ★★ 出包报告4：**多选要比完整集合**
    //   原来只比 arr[0] → 页面丢了 2 个功能值仍然 allPass=true（完全掩盖）
    // ★ 复合属性（dict）不能 String() —— 会变成 "[object Object]"！
    //   实测：尺寸 = {"长":"1000","宽":"100","厚":"11"} → 原来报 attr_尺寸: 1000 为 FAIL
    const _isComposite = arr && typeof arr === "object" && !Array.isArray(arr);
    const _wantAll = _isComposite
      ? Object.values(arr).map((x) => String(x).trim()).filter(Boolean)
      : Array.isArray(arr)
        ? arr.map((x) => String(x).trim()).filter(Boolean)
        : [String(arr ?? "").trim()];
    const want = _wantAll[0] ?? "";
    if (!want) continue;
    if (!(k in (raw.props || {}))) {
      add("attr_" + k, "pass", "(该类目无此属性，跳过)");
      continue;
    }
    const got = raw.props[k] || "";
        // ★ v1.1.93（R1 复验 2026-12-05）：日期类属性归一化比对
        //   pack 填「2026年」，页面被日历填成「2026-12-05」→ 原来判 FAIL（误报）
        const _isDateLabel = /日期|时间|年月/.test(String(k));
        const _ymd = (x) => {
          const m = String(x || '').match(/(\d{4})\D{0,3}(\d{1,2})?\D{0,3}(\d{1,2})?/);
          if (!m) return null;
          const y = m[1];
          const mo = m[2] ? String(Number(m[2])).padStart(2, '0') : null;
          const d = m[3] ? String(Number(m[3])).padStart(2, '0') : null;
          return { y, ym: mo ? y + '-' + mo : null, ymd: mo && d ? y + '-' + mo + '-' + d : null };
        };
        let _okAttr = got.includes(want);
        if (!_okAttr && (_isDateLabel || _ymd(want))) {
          const a = _ymd(want);
          const b = _ymd(got);
          if (a && b) {
            _okAttr = a.y === b.y
              && (!a.ym || !b.ym || a.ym === b.ym)
              && (!a.ymd || !b.ymd || a.ymd === b.ymd);
          }
        }
        // ★ 复合属性：每个子值（长/宽/厚）都要在页面上找到
        if (_isComposite) {
          const _missC = _wantAll.filter((v) => !String(got).includes(v));
          add("attr_" + k, _missC.length ? "fail" : "pass",
              _missC.length ? (got || "(空)") + " | 缺 " + _missC.join("/") : got + "（复合 " + _wantAll.length + "子值全中）");
          continue;
        }
        // ★ 多选：每个值都要在页面上找到
        if (_okAttr && _wantAll.length > 1) {
          const _miss = _wantAll.filter((v) => !String(got).includes(v));
          if (_miss.length) {
            add("attr_" + k, "fail", (got || "(空)") + " | 缺 " + _miss.join("/") + "（期望 " + _wantAll.join("/") + "）");
            continue;
          }
          add("attr_" + k, "pass", got + "（多选 " + _wantAll.length + "值全中）");
          continue;
        }
        add("attr_" + k, _okAttr ? "pass" : "fail", got || "(空)");
  }
  const V0 = [...new Set(SKUS.map((s) => String(s[DIMS[0]] ?? "")))];
  // ★ 单维（DIMS 只有 1 个）时 V1 必须为空数组：否则 DIMS[1]=undefined → V1=[""]（长度 1，校验误判 fail）
  // ★ B21：DIMS[1] 可能是「厚度」这种自带区（不建规格类型）→ V1 只取真维度的值
  const _realDims = DIMS.filter((d) => {
    const dn = String(d || '').replace(/分类$/, '').trim();
    return !/颜色/.test(dn) && !/厚度/.test(dn);
  });
  const _v1Dim = _realDims.length ? _realDims[_realDims.length - 1] : '';
  const V1 = _v1Dim
    ? [...new Set(SKUS.map((s2) => String(s2[_v1Dim] ?? "")))].filter((x) => String(x).trim())
    : [];
  const normDim = (x) => String(x || "").replace(/分类$/, "").trim();
  // 类目自带「颜色分类」承载第一维时，规格类型只剩第二维（尺寸）
  // ★★ v1.1.85（面膜 2026-12-05）：原来只看 DIMS[0]，但面膜 DIMS=[净含量,颜色]（颜色在第1维）
  //   → 判断失败 → 走错分支 → 误报「期望:净含量/颜色」
  const BUILTIN_COLOR = (raw.colorCatCount || 0) > 0 && (DIMS || []).some((d) => /颜色/.test(String(d || "")));
  if (BUILTIN_COLOR) {
    // ★ 3 维时 DIMS[1] 是"厚度"（也是自带区），真正的规格类型是最后一个维度（尺寸）
    const _specDim = DIMS.filter((d, i) => i > 0).filter((d) => {
      const dn = normDim(d);
      // ★ L2（上架层 2026-12-05）：排除**所有自带区**（不只是颜色/厚度）
      //   面膜的「净含量/包装规格」也是自带区，如果不排除，校验会期望它们变成规格类型
      if (/\u989c\u8272|\u539a\u5ea6|\u51c0\u542b\u91cf|\u5305\u88c5\u89c4\u683c|\u5c3a\u7801|\u514b\u91cd|\u91cd\u91cf/.test(dn)) return false;
      if (typeof coveredByBuiltin === 'function' && coveredByBuiltin(dn)) return false;
      // ★ B21：该维度在所有 SKU 里都没值 → 不是要建的规格类型
      return SKUS.some((x) => String(x[d] ?? '').trim());
    });
    // ★ B21：若本条包一个自建规格类型都没建（build=[]）→ 只校验「页面没多余类型」，不能 fallback 到 DIMS[last]（那是自带区）
    if (!_specDim.length) {
      const _extra = [normDim(raw.type1), normDim(raw.type2)].filter(Boolean);
      add("spec_types", _extra.length === 0 ? "pass" : "fail", "(仅自带区)" + (raw.type1 || "null") + "/" + (raw.type2 || "null") + (_extra.length ? " 多余:" + _extra.join("/") : ""));
    } else {
      const _wantSpec = _specDim[_specDim.length - 1];
      add("spec_types", normDim(raw.type1) === normDim(_wantSpec) ? "pass" : "fail", "颜色分类(自带)/" + raw.type1 + (normDim(raw.type1) === normDim(_wantSpec) ? "" : " 期望:" + _wantSpec));
    }
    add("spec_values_dim1", (raw.colorCatCount || 0) >= V0.length ? "pass" : "fail", "颜色分类 " + (raw.colorCatCount || 0) + "/" + V0.length);
    // ★ v1.1.86（面膜 2026-12-05）：原来拿 V1 当「第二维」，但面膜 V1 是「颜色」（自带区）
    //   正确：校验**自建维度**（排除所有自带区）的值是否都写进了规格表
    {
      const _BUILTIN_RE = /颜色|厚度|净含量|包装规格|尺码|克重|重量/;
      const _selfDims = (DIMS || []).map((d, i) => ({ d, i })).filter((x) => !_BUILTIN_RE.test(normDim(x.d)));
      const _wantVals = [...new Set(_selfDims.flatMap((x) => SKUS.map((k) => String(k[x.d] ?? "").trim()).filter(Boolean)))];
      const _gotVals = [...new Set([...(raw.dim1 || []), ...(raw.dim2 || [])])];
      const _miss = _wantVals.filter((v) => !_gotVals.includes(v));
      add("spec_values_dim2", _miss.length === 0 ? "pass" : "fail",
        JSON.stringify(_gotVals) + (_wantVals.length ? " 期望:" + JSON.stringify(_wantVals) : "(无自建维度)") + (_miss.length ? " 缺:" + JSON.stringify(_miss) : ""));
    }
  } else {
    // ★ 页面可能自带规格类型（如「款式」，有时出现有时不出现）→ 只校验「我要建的类型都在」，不要求页面没有多余
{
  const _want = (DIMS || []).filter(Boolean).map(normDim)
    .filter((t) => !/颜色|厚度|净含量|包装规格|尺码|克重|重量/.test(t));
  const _got = [normDim(raw.type1), normDim(raw.type2)].filter(Boolean);
  const _all = _want.every((t) => _got.includes(t));
  add("spec_types", _all ? "pass" : "fail", raw.type1 + "/" + raw.type2 + (_all ? "" : " 期望:" + _want.join("/")));
}
    {
      // ★ v1.1.86（面膜 2026-12-05）：自建维度可能不在 V0 位置（面膜 V0=净含量是自带区）
      //   → 按「自建维度的值都写进去了吗」来校验
      // ★★ v1.1.96（审阅者 1.1.95 复验）：**用 ⑥ 实际建出的维度**，不能按名字猜
      //   手机壳/四件套的「颜色」是**实际建的规格类型**（5d probe=[]，无自带区）
      //   但名字命中 /颜色/ 被当成自带区排除 → 期望值错 → 误报
      const _BUILTIN_RE2 = /颜色|厚度|净含量|包装规格|尺码|克重|重量/;
      const _built = Array.isArray(builtDims) && builtDims.length
        ? builtDims.map((x) => normDim(x))
        : (DIMS || []).filter((d) => !_BUILTIN_RE2.test(normDim(d)));
      const _selfDims2 = (DIMS || []).filter((d) => _built.includes(normDim(d)));
      // ★★ v1.1.97（审阅者 1.1.95 复验）：dim1 只校验**第一维**、dim2 校验**第二维**
      //   （之前把两维的值全塞进 dim1 → 2 维时误报「缺:第二维的值」）
      const _valsOf = (dn) => [...new Set(SKUS.map((k) => String(k[dn] ?? "").trim()).filter(Boolean))];
      const _want1 = _selfDims2.length >= 1 ? _valsOf(_selfDims2[0]) : [];
      const _want2 = _selfDims2.length >= 2 ? _valsOf(_selfDims2[1]) : [];
      const _got1 = raw.dim1 || [];
      const _got2 = raw.dim2 || [];
      const _miss1 = _want1.filter((v) => !_got1.includes(v));
      add("spec_values_dim1", _miss1.length === 0 ? "pass" : "fail",
        JSON.stringify(_got1) + (_want1.length ? " 期望:" + JSON.stringify(_want1) : "(无自建维度)") + (_miss1.length ? " 缺:" + JSON.stringify(_miss1) : ""));
      if (_selfDims2.length >= 2) {
        const _miss2 = _want2.filter((v) => !_got2.includes(v));
        add("spec_values_dim2", _miss2.length === 0 ? "pass" : "fail",
          JSON.stringify(_got2) + " 期望:" + JSON.stringify(_want2) + (_miss2.length ? " 缺:" + JSON.stringify(_miss2) : ""));
      }
    }
  }

  // 虚拟列表下 raw.rows 只是可见行（如 72 行只渲染 18 行）→ 用跨窗口扫描结果
  const scannedCount = scanned.count || raw.rows;
  const scannedFilled = scanned.rows.filter((r) => (r.inputs || []).slice(0, 4).every((x) => String(x || "").trim())).length;
  const scannedThumbs = scanned.rows.filter((r) => r.hasImg).length;
  add("sku_rows", scannedCount === SKUS.length ? "pass" : "fail", `${scannedCount}/${SKUS.length}` + (raw.rows !== scannedCount ? ` (可见 ${raw.rows})` : ""));
  add("sku_rows_filled", scannedFilled === SKUS.length ? "pass" : "fail", `${scannedFilled}/${SKUS.length}`);
  add("sku_previews", scannedThumbs === SKUS.length ? "pass" : "fail", `${scannedThumbs}/${SKUS.length}`);
  add("ref_price", raw.ref === String(P.ref_price) ? "pass" : "fail", raw.ref);
  const mainN = (P.main_images || []).length;
  add("main_images", raw.counters.some((c) => c.up === mainN) ? "pass" : "fail", JSON.stringify(raw.counters.slice(0, 2)));
  const detN = (P.detail_images || []).length;
  {
    // 计数器会虚高（上传失败的占位也计入 N/50），必须同时核对容器数与失败标记
    const dz = await readDetailZone(page).catch(() => ({ counter: null, containers: 0, failed: 0, noImg: 0 }));
    const counterOk = raw.counters.some((c) => c.total === 50 && c.up === detN);
    const structOk = (dz.containers || 0) === detN && (dz.failed || 0) === 0 && (dz.noImg || 0) === 0 && (dz.realImgs || 0) === detN;
    add(
      "detail_images",
      counterOk && structOk ? "pass" : "fail",
      JSON.stringify({ counterUp: dz.counter, containers: dz.containers, failed: dz.failed, noImg: dz.noImg, realImgs: dz.realImgs ?? null, want: detN })
    );
  }
  const A = P._assets || {};
  if (raw.videoDone) add("product_video", "pass", raw.videoInfo ? JSON.stringify(raw.videoInfo).slice(0, 60) : "");
  else if (A.videoExpected === false) add("product_video", "pass", "素材包无视频(跳过)");
  else add("product_video", "fail", raw.videoInfo ? JSON.stringify(raw.videoInfo).slice(0, 60) : "(未找到商品视频区)");
  if (raw.whiteBgDone) add("white_bg_image", "pass", raw.whiteBgInfo ? JSON.stringify(raw.whiteBgInfo) : "");
  else if (A.whiteBgExpected === false) add("white_bg_image", "pass", "素材包无白底图(跳过)");
  else add("white_bg_image", "fail", raw.whiteBgInfo ? JSON.stringify(raw.whiteBgInfo) : "(未找到白底图区)");
  {
    const _errs = String(raw.errs == null ? "" : raw.errs);
    const _texts = Array.isArray(raw.errTexts) ? raw.errTexts : [];
    // ★ L6：页面上的「XX不能为空」往往是**动态必填**（跟踪里没有）
    //   要明确报出来，而不是只说「错误（1）」
    const _extra = _texts.length ? " 缺: " + _texts.join(" / ") + "（页面动态必填，跟踪里可能没有）" : "";
    add("errors", _errs === "0" ? "pass" : "fail", "错误（" + _errs + "）" + _extra);
  }

  // ── 数值级校验（移植插件的 11 项）──
  const numv = (x) => Number(String(x ?? "").replace(/[^\d.-]/g, ""));
  const expectKeys = SKUS0.map((s2) => DIMS0.map((d) => String(s2[d] ?? "")).join("|"));
  const gotKeys = scanned.rows.map((r) => r.key);
  const missKeys = expectKeys.filter((k) => !gotKeys.includes(k));
  add("scroll_coverage", missKeys.length === 0 ? "pass" : "fail", `读回 ${gotKeys.length}/${expectKeys.length}` + (missKeys.length ? ` 缺:${missKeys.slice(0, 3).join(",")}` : ""));
  add("sku_count", scanned.count === SKUS0.length ? "pass" : "fail", `${scanned.count}/${SKUS0.length}`);

  const empties = scanned.rows.filter((r) => !String(r.inputs?.[0] ?? "").trim());
  add("no_empty_stock", empties.length === 0 ? "pass" : "fail", `${empties.length} 行空库存`);

  const expStock = SKUS0.reduce((a, s2) => a + (Number(s2.stock) || 0), 0);
  const gotStock = scanned.rows.reduce((a, r) => a + (Number(r.inputs?.[0]) || 0), 0);
  add("total_stock", gotStock === expStock ? "pass" : "fail", `${gotStock}/${expStock}`);

  const stockBad = scanned.rows.filter((r) => numv(r.inputs?.[0]) !== Number(r.sku?.stock));
  add("stock_match", stockBad.length === 0 ? "pass" : "fail", `${stockBad.length} 行库存不符`);

  const priceBad = scanned.rows.filter(
    (r) => numv(r.inputs?.[1]) !== Number(r.sku?.group_price) || numv(r.inputs?.[2]) !== Number(r.sku?.single_price)
  );
  add("price_match", priceBad.length === 0 ? "pass" : "fail", `${priceBad.length} 行价格不符`);
  add("price_displayed", raw.price ? "pass" : "fail", raw.price || "(页面无拼单价区间)");

  const codes = scanned.rows.map((r) => String(r.inputs?.[3] ?? "").trim());
  add("codes_nonempty", codes.every((c) => c) ? "pass" : "fail", `${codes.filter((c) => !c).length} 个空编码`);

  const expCodes = new Set(SKUS0.map((s2) => String(s2.code)));
  const gotCodes = new Set(codes.filter(Boolean));
  const missCodes = [...expCodes].filter((c) => !gotCodes.has(c));
  add("codes_exact", missCodes.length === 0 && gotCodes.size === expCodes.size ? "pass" : "fail", `缺 ${missCodes.length} 个 / 多 ${[...gotCodes].filter((c) => !expCodes.has(c)).length} 个`);

  const rowCodeBad = scanned.rows.filter((r) => String(r.inputs?.[3] ?? "").trim() !== String(r.sku?.code));
  add("code_per_row", rowCodeBad.length === 0 ? "pass" : "fail", `${rowCodeBad.length} 行编码不符`);

  add("packaging_label", (pkg?.uploaded ?? 0) === 0 ? "pass" : "fail", pkg ? `已上传 ${pkg.uploaded}/${pkg.total}` : "无包装标签图区");

  const anyFail = checks.some((c) => c.status !== "pass");
  return { allPass: !anyFail, anyFail, checks, raw };
}

// ═══════════════════════════════════════════════════════════════════════════
// 插件 API 对齐层：把 pdd_flow.js 的**全部导出**在 ego 下补齐（同名同义）
// 纯函数（normalizeTitle/codeSet/fingerprint/...）在文件头部的 _vendor 区块，
// 行为与插件逐字一致；页面相关的在此实现 ego 版本。
// ═══════════════════════════════════════════════════════════════════════════

/** ego 无 Playwright；保留同名函数以保持 API 完整（用于兼容调用方） */
export function resolvePlaywrightCore() {
  throw new Error("ego_backend_has_no_playwright：本端口用 ego API 驱动，不使用 playwright-core");
}

/** ego 的浏览器不需要断开（space 由 ego 管理）；保留同名空实现 */
export async function disconnectPage(_browser) {
  return { ok: true, note: "ego space 由 ego-lite 管理，无需断连" };
}

/** 单个属性填写（插件 pickAttr 语义）：打开该属性下拉 → 精确点值 → 读回 */
export async function pickAttr(page, label, value) {
  const r = await applyAttributesByCandidates(page, { [label]: [value] }).catch((e) => ({ needReview: [{ why: e.message }] }));
  const hit = (r.results || [])[0] || {};
  return { label, value, ok: !!hit.ok, how: hit.how || null, got: hit.got ?? null, options: hit.options };
}

/** 插件 applyAttributes 语义：逐个属性填；候选数组取第一个 */
export async function applyAttributes(page, attrs) {
  return applyAttributesByCandidates(page, attrs);
}

/** 插件 pickAttrByCandidates 语义：按候选顺序试，直到某个值填成功 */
export async function pickAttrByCandidates(page, label, candidates) {
  const list = (candidates || []).map((x) => String(x ?? "")).filter(Boolean);
  const tried = [];
  for (const v of list) {
    const r = await pickAttr(page, label, v);
    tried.push({ value: v, ok: r.ok, got: r.got });
    if (r.ok) return { label, ok: true, value: v, got: r.got, tried };
  }
  // ★ P1-11：readDropdownOptions 现在返回 {options, scoped}
  const _opts2 = await readDropdownOptions(page).catch(() => ({ options: [], scoped: false }));
  return {
    label,
    ok: false,
    tried,
    options: (_opts2 && _opts2.options) || [],
    optionsScoped: !!(_opts2 && _opts2.scoped),
    reason: 'no_candidate_matched',
  };
}

/** 插件 readZoneCounter / zoneByCounter 语义：按区域关键词读「已上传 N/M」 */
export async function zoneByCounter(page, keyword, total) {
  const counters = await readImageCounters(page).catch(() => []);
  const hit = counters.find((c) => (total ? c.total === total : true) && new RegExp(keyword).test(c.ctx || ""))
    || counters.find((c) => (total ? c.total === total : true));
  return hit ? { keyword, uploaded: hit.up, total: hit.total, ctx: hit.ctx } : null;
}

export async function readZoneCounter(page, keyword, total) {
  const z = await zoneByCounter(page, keyword, total);
  return z ? { uploaded: z.uploaded, total: z.total } : null;
}

export async function waitForZoneCounter(page, keyword, total, { expectMin = 1, timeoutMs = 60000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await readZoneCounter(page, keyword, total);
    if (last && last.uploaded >= expectMin) return { ok: true, ...last, waitedMs: timeoutMs - (deadline - Date.now()) };
    await sleep(1200);
  }
  return { ok: false, last };
}

/** 插件 waitForUploadProgress 语义：轮询某区域计数达到 expectMin */
export async function waitForUploadProgress(page, { expectMin = 1, expectTotal = null, timeoutMs = 30000, keyword = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const counters = await readImageCounters(page).catch(() => []);
    const pool = counters.filter((c) => (expectTotal == null || c.total === expectTotal) && (!keyword || new RegExp(keyword).test(c.ctx || "")));
    last = pool.sort((a, b) => b.up - a.up)[0] || last;
    if (last && last.up >= expectMin) return { ok: true, uploaded: last.up, total: last.total, ctx: last.ctx };
    await sleep(1000);
  }
  return { ok: false, last };
}

/** 插件 quickZoneCount 语义：一次性快读（计数 + 缩略图数量） */
export async function quickZoneCount(page, keyword, capacity = 10) {
  return page.evaluate(({ kw, cap }) => {
    const norm = (x) => (x || "").replace(/\s+/g, " ").trim();
    const b = norm(document.body.innerText);
    const re = new RegExp(kw + "[\\s\\S]{0,240}?(?:已上传\\s*(\\d+)\\s*/\\s*" + cap + "|上传图片\\s*\\(\\s*(\\d+)\\s*/\\s*" + cap + ")");
    const m = b.match(re);
    const counter = m ? Number(m[1] != null ? m[1] : m[2]) : null;
    let thumbs = 0;
    for (const el of [...document.querySelectorAll("input[type=file]")]) {
      let p2 = el.parentElement;
      for (let k = 0; k < 8 && p2; k++) {
        const t = norm(p2.innerText);
        if (new RegExp(kw).test(t) && /(?:已上传\s*\d+\s*\/\s*\d+|上传图片\s*\()/.test(t)) {
          thumbs = p2.querySelectorAll("[class*=uploadItem], [class*=imageWrapper], [class*=UploadItem], img").length;
          return { counter, thumbs, how: thumbs >= cap ? "zone_thumb_quick" : "zone_counter_quick" };
        }
        p2 = p2.parentElement;
      }
    }
    return { counter, thumbs, how: "page_thumb_quick" };
  }, { kw: keyword, cap: capacity }).catch(() => ({ counter: null, thumbs: 0, how: "quick_failed" }));
}

/** 插件 uploadZone 语义：往某图区一次上传（内部复用 ego 的逐张实现） */
export async function uploadZone(page, keyword, total, files, opts = {}) {
  return uploadZoneFast(page, keyword, total, files, opts);
}

/** 插件 readDropdownFieldValue 语义：读某属性当前值（form-item → input / chip 文本） */
export async function readDropdownFieldValue(page, label) {
  return readAttr(page, label);
}

/** 插件 specGroups 语义：返回 {t1,t2,g0,g1} */
export async function specGroups(page) {
  const st = await readSpecGroups(page);
  return { t1: st.type1, t2: st.type2, g0: st.groups[0], g1: st.groups[1] };
}

/** 插件 scanSkuKeys 语义：跨窗口读矩阵组合 */
export async function scanSkuKeys(page, dimNames, dimValues) {
  const r = await countMatrixKeys(page, dimNames, dimValues);
  return r.keys;
}

/** 插件 addSpecValues 语义：向某维度追加值（逐个 robustCommit） */
export async function addSpecValues(page, typeIndex, values) {
  const out = [];
  for (const v of values || []) {
    const r = await robustCommitSpecValue(page, typeIndex + 1, v).catch((e) => ({ ok: false, reason: e.message }));
    out.push({ v, ...r });
    await sleep(200);
  }
  return out;
}

export async function addSpecValuesRobust(page, typeIndex, values) {
  return addSpecValues(page, typeIndex, values);
}

/** 插件 clearSpecValues 语义：清空某维度的所有值 */
export async function clearSpecValues(page, typeIndex) {
  const before = await readSpecGroups(page);
  const list = (typeIndex === 1 ? before.groups[1] : before.groups[0]) || [];
  const removed = [];
  for (const v of list) {
    const r = await removeSpecValue(page, typeIndex + 1, v).catch(() => ({ ok: false }));
    removed.push({ v, ok: r.ok });
  }
  return { removed };
}

/** 插件 ensureSpecValuesRobust 语义：确保某维度值齐全（缺的补、多的删） */
export async function ensureSpecValuesRobust(page, dimNames, dimValues, { maxRetry = 3 } = {}) {
  const res = await ensureSpecTable(page, dimNames, dimValues, { maxRound: maxRetry });
  return { ok: res.ok, matrix: res.matrix, rounds: res.rounds };
}

/** 插件 fillEmptySkuRows 语义：把库存为空的行按数据补齐 */
export async function fillEmptySkuRows(page, P) {
  const r = await fillSkuRowsAndVerify(page, P, { rounds: 2 }).catch((e) => ({ ok: false, err: e.message }));
  return { ok: r.ok, covered: r.covered, okRows: r.ok, expected: r.expected };
}

/** 插件 waitForFormReady 语义：等表单骨架就绪 */
export async function waitForFormReady(page, { timeoutMs = 40000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await page.evaluate(() => {
      const t = (document.body.innerText || "").replace(/\s+/g, " ");
      return {
        onForm: location.href.includes("goods_add"),
        hasCarousel: t.includes("商品轮播图"),
        hasBrand: t.includes("品牌"),
        hasModify: t.includes("修改分类"),
      };
    }).catch(() => null);
    if (last && last.onForm && last.hasCarousel && last.hasModify) return { ok: true, ...last };
    await sleep(1000);
  }
  return { ok: false, last };
}

/** 插件 waitForUploads 语义：等某数量的图片上传完成 */
export async function waitForUploads(page, expect, { capacity = 10, timeoutMs = 120000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await waitForUploadProgress(page, { expectMin: expect, expectTotal: capacity, timeoutMs: 3000 }).catch(() => null);
    if (last && (last.ok || (last.last && last.last.up >= expect))) return { ok: true, ...(last.last || last) };
    await sleep(1000);
  }
  return { ok: false, last };
}

/** 插件 waitForImageInput 语义：等某个图区的 file input 出现 */
export async function waitForImageInput(page, { timeoutMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await page.evaluate(() => {
      const vis = (e) => !!(e && e.offsetParent);
      return [...document.querySelectorAll("input[type=file]")].some(vis) || document.querySelectorAll("input[type=file]").length > 0;
    }).catch(() => false);
    if (ok) return { ok: true };
    await sleep(800);
  }
  return { ok: false };
}

/** 插件 pickCategoryExact 语义：精确选类目并确认 */
export async function pickCategoryExact(page, catPath, opts = {}) {
  return searchCategory(page, catPath, { confirm: true, ...opts });
}

/** 插件 probeShop 语义：读当前店铺/登录态 */
export async function probeShop(page) {
  return page.evaluate(() => {
    const norm = (x) => (x || "").replace(/\s+/g, " ").trim();
    const t = norm(document.body.innerText);
    return {
      loggedOut: /\/login/i.test(location.href),
      url: location.href.slice(0, 90),
      title: document.title,
      shopName: (t.match(/([\u4e00-\u9fa5]{2,10})(家居|百货|优品|旗舰|专营|商贸)/) || [])[0] || null,
      bodyLen: t.length,
    };
  }).catch(() => ({ loggedOut: true, url: "", title: "", shopName: null, bodyLen: 0 }));
}

/** 插件 probePagesAlive 语义：报告存活标签 */
export async function probePagesAlive(task) {
  const tabs = await (task ? task.tabs() : []).catch(() => []);
  return { count: tabs.length, tabs: tabs.map((t2) => ({ label: t2.label, url: (t2.url || "").slice(0, 70), title: t2.title })) };
}

/** 插件 cleanupShopTabs 语义：ego 下**只报告不关闭**（用户标签不可擅动） */
export async function cleanupShopTabs(task) {
  const info = await probePagesAlive(task);
  return { closed: [], reported: info, note: "ego 下不自动关闭用户的标签" };
}

/** 插件 closeTarget 语义：关闭指定 page */
export async function closeTarget(page) {
  try {
    await page.close();
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e.message).slice(0, 80) };
  }
}

/** 插件 submitProduct 语义：点「提交并上架」并处理确认弹窗（默认流程不调用） */
export async function submitProduct(page, vf, { timeoutMs = 45000, dialogPolicy = null } = {}) {
  // allPass=false 一律禁止提交（fail / unknown 都不行）
  if (vf && vf.allPass === false) return { success: false, reason: "validation_not_pass" };
  // ★ 报告 2026-12-10：弹窗策略。默认 'fail'（不自动点「继续提交」，避免履约承诺变严）
  //   'force' 时才点。业务风险不能默认接受。
  const SUBMIT_DIALOG_POLICY = String(dialogPolicy || "fail").toLowerCase() === "force" ? "force" : "fail";

  const pos = await page
    .evaluate(() => {
      const norm = (x) => (x || "").replace(/\s+/g, " ").trim();
      const vis = (e) => !!(e && e.offsetParent);
      const btns = [...document.querySelectorAll("button, [role=button]")].filter(
        (b) => vis(b) && /^(提交并上架|提交)$/.test(norm(b.innerText)) && !b.disabled
      );
      if (!btns.length) return null;
      const el = btns[btns.length - 1];
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: norm(el.innerText) };
    })
    .catch(() => null);
  if (!pos) return { success: false, reason: "submit_button_not_found" };

  await page.mouse.click(pos.x, pos.y, { label: "submit listing" });

  // 真正判据：URL 跳到 goods_add/success；中间可能出现「确定/确认」低价提醒弹窗
  const deadline = Date.now() + timeoutMs;
  let confirmed = null;
  let lastDiag = null;
  let sawSubmitting = false;
  let lastUrl = "";
  while (Date.now() < deadline) {
    await sleep(700);
    const st = await page
      .evaluate(() => {
        const norm = (x) => (x || "").replace(/\s+/g, " ").trim();
        const vis = (e) => !!(e && e.offsetParent);
        const btns = [...document.querySelectorAll("button, [role=button]")].filter(vis);
        const dlgs = btns.filter((b) => /^(确定|确认|确认提交|提交)$/.test(norm(b.innerText)) && !b.disabled);
        let dpos = null;
        if (dlgs.length) {
          const b = dlgs[dlgs.length - 1];
          b.scrollIntoView({ block: "center" });
          const r = b.getBoundingClientRect();
          dpos = { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), txt: norm(b.innerText) };
        }
        const subBtn = btns.find((b) => /提交中/.test(norm(b.innerText)));
        const t = norm(document.body.innerText);
        const tips = t.split(/\n|\r/).map(norm).filter((x) => x && x.length < 90 && /失败|错误|不能|请补充|必填|拦截|审核|风险|低价|不支持|受限/.test(x)).slice(0, 6);
        const errN = (t.match(/错误（(\d+)）/) || [])[1] || null;
        return { url: location.href, dialogPos: dpos, submitting: !!subBtn, diag: { errN, tips, len: t.length } };
      })
      .catch(() => null);
    if (!st) continue;
    lastUrl = st.url || "";
    if (st.diag) lastDiag = st.diag;
    if (st.submitting) sawSubmitting = true;
    if (/goods_add\/success|success\?goods_id/.test(lastUrl)) break;

    // ★★ 报告 2026-12-10：**先识别阻断弹窗，再决定点不点**
    //   原来只看「确定/确认/提交」按钮直接点 →
    //     · 价格预警（最高价需在最低价5.5倍内）根本点不好，只会等到 45s 超时
    //     · 发货时间不一致弹窗的「继续提交」不能默认点（会把履约承诺变严）
    //     · 失败只报 no_success_url_after_45000ms，完全看不出真实原因
    //   现在：抓弹窗文案 + 按类型分流（低价提醒自动确认；预警/不一致 → fail 并上报）。
    const _dlg = await page
      .evaluate(() => {
        const norm = (x) => (x || "").replace(/\s+/g, " ").trim();
        const vis = (e) => !!(e && e.offsetParent);
        const nodes = [
          ...document.querySelectorAll('[role=dialog], [class*="modal"], [class*="Modal"], [class*="dialog"], [class*="Dialog"]'),
        ].filter(vis);
        for (const e of nodes) {
          const text = norm(e.innerText);
          if (!text) continue;
          const buttons = [...e.querySelectorAll("button, [role=button]")].filter(vis).map((b) => ({
            text: norm(b.innerText),
            disabled: !!b.disabled,
            x: Math.round(b.getBoundingClientRect().x + b.getBoundingClientRect().width / 2),
            y: Math.round(b.getBoundingClientRect().y + b.getBoundingClientRect().height / 2),
          }));
          if (!buttons.length) continue;
          return { text: text.slice(0, 600), buttons };
        }
        return null;
      })
      .catch(() => null);

    if (_dlg) {
      const _t = _dlg.text;
      // ① 价格预警：不可自动处理（需改价）→ 立即 fail 带原文
      if (/\u4ef7格\u9884\u8b66|5\.5\u500d/.test(_t)) {
        return {
          success: false, blocked: true, url: String(lastUrl).slice(0, 160), confirmed, sawSubmitting,
          goodsId: (lastUrl.match(/goods_id=(\d+)/) || [])[1] || null,
          dialog: { text: _t, buttons: _dlg.buttons.map((b) => b.text) },
          reason: "submit_blocked_by_dialog:" + _t.slice(0, 120),
          diag: lastDiag,
        };
      }
      // ② 发货时间不一致：默认**不**点「继续提交」（会把履约承诺变严）
      if (/\u627f\u8bfa\u53d1\u8d27\u65f6\u95f4/.test(_t) && /\u4e0d\u4e00\u81f4/.test(_t)) {
        if (SUBMIT_DIALOG_POLICY === "force") {
          const _go = _dlg.buttons.find((b) => /\u7ee7\u7eed\u63d0\u4ea4/.test(b.text) && !b.disabled);
          if (_go) {
            await page.mouse.click(_go.x, _go.y, { label: "submit force continue" }).catch(() => {});
            await sleep(1500);
            continue;
          }
        }
        return {
          success: false, blocked: true, url: String(lastUrl).slice(0, 160), confirmed, sawSubmitting,
          goodsId: (lastUrl.match(/goods_id=(\d+)/) || [])[1] || null,
          dialog: { text: _t, buttons: _dlg.buttons.map((b) => b.text) },
          reason: "submit_blocked_by_dialog:" + _t.slice(0, 120),
          diag: lastDiag,
        };
      }
      // ③ 低价提醒（现有行为：自动确认）
      if (/\u4f4e\u4ef7/.test(_t)) {
        const _ok = _dlg.buttons.find((b) => /^(\u786e\u5b9a|\u786e\u8ba4|\u786e\u8ba4\u63d0\u4ea4|\u63d0\u4ea4)$/.test(b.text) && !b.disabled);
        if (_ok) {
          confirmed = _ok.text;
          await page.mouse.click(_ok.x, _ok.y, { label: "confirm low price tip" }).catch(() => {});
          await sleep(1500);
          continue;
        }
      }
      // ④ 未知弹窗 → 不瞎点，带原文 fail（让人能看懂）
      const _guess = _dlg.buttons.find((b) => /^(\u786e\u5b9a|\u786e\u8ba4|\u786e\u8ba4\u63d0\u4ea4|\u63d0\u4ea4)$/.test(b.text) && !b.disabled);
      if (!_guess) {
        return {
          success: false, blocked: true, url: String(lastUrl).slice(0, 160), confirmed, sawSubmitting,
          goodsId: (lastUrl.match(/goods_id=(\d+)/) || [])[1] || null,
          dialog: { text: _t, buttons: _dlg.buttons.map((b) => b.text) },
          reason: "submit_blocked_by_dialog:" + _t.slice(0, 120),
          diag: lastDiag,
        };
      }
      // 其他带确认按钮的弹窗 → 保持原行为（点确定），但记下 dialog
      confirmed = _guess.text;
      await page.mouse.click(_guess.x, _guess.y, { label: "confirm submit" }).catch(() => {});
      await sleep(1500);
      continue;
    }

    // · 旧路径（没识别到 dialog 容器）：保留原来的「确定按钮」兜底
    if (st.dialogPos) {
      confirmed = st.dialogPos.txt;
      await page.mouse.click(st.dialogPos.x, st.dialogPos.y, { label: "confirm submit" });
      await sleep(1500);
    }
  }

  const ok = /goods_add\/success|success\?goods_id/.test(lastUrl);
  const goodsId = (lastUrl.match(/goods_id=(\d+)/) || [])[1] || null;
  return {
    success: ok,
    url: String(lastUrl).slice(0, 160),
    confirmed,
    sawSubmitting,
    goodsId,
    dialog: null,
    reason: ok ? null : "no_success_url_after_" + timeoutMs + "ms",
    diag: lastDiag,
  };
}

/** 插件 verifyListed 语义：到商品列表查该商品状态 */
export async function verifyListed(page, goodsId) {
  const deadline = Date.now() + 60000;
  let last = null;
  while (Date.now() < deadline) {
    await gotoUrl(page, "https://mms.pinduoduo.com/goods/goods_list");
    await page.waitForLoadState().catch(() => {});
    await sleep(3000);
    last = await page.evaluate((gid) => {
      const t = (document.body.innerText || "").replace(/\s+/g, " ");
      const has = t.includes(String(gid));
      const statuses = ["销售中", "审核中", "已下架", "待审核", "在售", "仓库中"].filter((x) => t.includes(x));
      return { found: has, statuses, url: location.href.slice(0, 90) };
    }, goodsId).catch(() => null);
    if (last && last.found) return { status: last.statuses[0] || "found", ...last };
    await sleep(2000);
  }
  return { status: last ? "not_on_sale" : "unknown", ...(last || {}) };
}

/** 插件 listProductSafe 语义：在商品列表按标题搜索 */
export async function listProductSafe(page, title) {
  await gotoUrl(page, LIST_URL);
  await page.waitForLoadState().catch(() => {});
  await sleep(3000);
  const box = await page.evaluate(() => {
    const el = [...document.querySelectorAll("input")].find((i) => i.offsetParent && /商品名称|商品标题/.test(i.placeholder || ""));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }).catch(() => null);
  if (!box) return { ok: false, reason: "search_not_found" };
  await page.mouse.click(box.x, box.y, { label: "goods search" });
  await sleep(200);
  await page.keyboard.press("Control+a").catch(() => {});
  await page.keyboard.press("Backspace").catch(() => {});
  await page.keyboard.insertText(String(title));
  await page.keyboard.press("Enter");
  await sleep(3500);
  const found = await page.evaluate((t2) => (document.body.innerText || "").includes(t2), String(title)).catch(() => false);
  return { ok: true, found };
}

/** 插件 enforceCriticalOnForm 语义：表单上把主图/详情/预览图补齐到期望数量 */
export async function enforceCriticalOnForm(page, P, { mainFiles = [], colorToFile = {}, previewByCode = {} } = {}) {
  const out = {};
  if (mainFiles.length) out.main = await uploadZoneFast(page, "商品轮播图", 10, mainFiles, { timeoutMs: 180000 }).catch((e) => ({ ok: false, err: e.message }));
  out.previews = await uploadMissingPreviews(page, P, { colorToFile, previewByCode }).catch((e) => ({ ok: false, err: e.message }));
  out.previewsAfter = await countPreviewCells(page, P).catch(() => null);
  return out;
}

/** 插件 fillProductForm 语义（旧的一体化入口）：按 ③→⑩ 填完整表单（不含类目/主图上传） */
export async function fillProductForm(page, P, opts = {}) {
  const {
    D = {},
    task = null,
    shotsDir = null,
    shots = false,
    capacity = 10,
    timeoutMs = 240000,
    freightTemplate = "",
    skipDuplicate = false,
    log = () => {},
  } = opts;

  const out = { ok: false, phase: "start", steps: {}, order: [] };
  const t0 = Date.now();
  const mark = (k, v) => {
    out.steps[k] = v;
    out.order.push(k);
    log(k, v);
  };
  const snap = async (name) => {
    if (!shots || !shotsDir) return null;
    const r = await shotPage(page, shotsDir, name).catch(() => null);
    return r && r.ok ? r.path : null;
  };
  const fail = (phase, msg) => {
    out.phase = phase;
    out.error = String(msg || "").slice(0, 240);
    out.ms = Date.now() - t0;
    throw new Error(String(msg || phase));
  };

  try {
    // ⓪ 数据预检（不动浏览器先拦坏数据）
    const pl = await validateListingPayload(P, D).catch((e) => ({ ok: false, blocking: ["precheck_error:" + String(e.message).slice(0, 80)], warnings: [] }));
    mark("precheck", { ok: pl.ok, blocking: pl.blocking, warnings: pl.warnings });
    if (!pl.ok) fail("precheck", "payload_precheck_failed:" + (pl.blocking || []).join(","));

    // ⓪ 查重（默认关；正式入口由 runner 单独把关）
    if (skipDuplicate === false && opts.dupCheck === true) {
      const dup = await checkDuplicate(page, P.title, P.skus || []).catch(() => "search_failed");
      mark("duplicate", dup);
      if (dup !== "not_found") fail("duplicate", "duplicate_check_failed:" + dup);
    }

    // ① 打开发布页
    let url = await page.url();
    if (task) {
      const opened = await openPublishPage(task, page);
      page = opened.page;
      mark("open_publish", { how: opened.how, url: (await page.url()).slice(0, 120) });
    } else {
      await gotoUrl(page, "https://mms.pinduoduo.com/goods/category");
      await sleep(3500);
      mark("open_publish", { how: "goto_category", url: (await page.url()).slice(0, 120) });
    }
    await dismissOverlays(page);
    url = await page.url();

    // ② 类目页分流（旧版 / 新版 / 已在表单）
    const kind = await detectCategoryPage(page);
    mark("category_page", { kind: kind.kind, url: ((kind.evidence || {}).url || url).slice(0, 120) });
    await snap("① 类目页");

    const onForm = url.includes("goods_add");
    if (!onForm) {
      if (kind.kind === "old") {
        const sc = await searchCategory(page, P.category, { confirm: true });
        mark("search_category", { ok: sc.ok, reason: sc.reason, chosen: sc.chosen });
        if (!sc.ok) fail("category", "category_failed_old:" + sc.reason);
        await sleep(2500);
        const hasNext = await page.evaluate(() => [...document.querySelectorAll("button")].some((b) => b.offsetParent && /下一步/.test(b.innerText || "")));
        if (hasNext) {
          await clickText(page, "下一步", { exact: false, timeoutMs: 15000 }).catch(() => {});
          await sleep(6000);
        }
        const mu = await uploadMainImages(page, D.main_images || [], { capacity });
        mark("main_images", mu);
        if (!mu.ok) fail("main_images", "main_upload_failed");
        mark("title", await fillTitle(page, P.title));
      } else {
        // 新版：先主图 + 标题，才会出现「手动选择商品分类」入口
        const mu = await uploadMainImages(page, (D.main_images || []).slice(0, capacity), { capacity });
        mark("main_images", mu);
        if (!mu.ok) fail("main_images", "main_upload_failed");
        mark("title", await fillTitle(page, P.title));
        mark("picker", await openManualCategoryPicker(page));
        const sc = await searchCategory(page, P.category, { confirm: true });
        mark("search_category", { ok: sc.ok, reason: sc.reason, chosen: sc.chosen });
        if (!sc.ok) fail("category", "category_failed:" + sc.reason);
        const nx = await goNextToForm(page);
        mark("next_to_form", { ok: nx.ok, category: nx.category });
        if (!nx.ok) fail("category", "not_on_form");
        const catNow = nx.category || nx.categoryRaw || "";
        if (!pathSuffixMatch(catNow, P.category)) fail("category", "category_mismatch_on_form:" + catNow);
      }
      if (!(await page.url()).includes("goods_add")) fail("category", "not_on_form_after_category");
    } else {
      mark("on_form", true);
    }
    await snap("② 表单");
    out.url = (await page.url()).slice(0, 140);
    out.goodsId = (out.url.match(/goods_id=(\d+)/) || [])[1] || null;

    // ③ 详情图 + ④a 包装标签图清零
    const dz = await uploadZoneFast(page, "商品详情", 50, D.detail_images || [], { timeoutMs: timeoutMs, waitMs: Math.round(timeoutMs * 0.6) });
    mark("detail_images", dz);
    const mi = await mainImagesState(page).catch(() => null);
    let plz = await packagingLabelState(page).catch(() => null);
    if (plz && plz.uploaded > 0) {
      const cl = await clearZone(page, "包装标签图", plz.total || 10);
      plz = cl.state || (await packagingLabelState(page).catch(() => null));
    }
    mark("main_packaging", { main: mi, packaging: plz });

    // ④b 商品视频（有就给）
    const videoFile = opts.video || null;
    if (videoFile) {
      const vr = await uploadVideo(page, "商品视频", videoFile, { timeoutMs: timeoutMs });
      mark("product_video", { ok: vr.ok, already: vr.already, how: vr.how, reason: vr.reason, state: vr.state });
    }

    // ④c 白底图（有就给）
    const whiteBg = opts.whiteBg || null;
    if (whiteBg) {
      const wr = await uploadWhiteBg(page, whiteBg, { timeoutMs: Math.round(timeoutMs * 0.75) });
      mark("white_bg_image", { ok: wr.ok, already: wr.already, reason: wr.reason, state: wr.state });
    }
    await snap("④ 图片完成");

    // ⑤ 品牌 + 属性
    mark("brand", await fillBrand(page, P.brand || "祺讯"));
    const DIRECT = new Set(["厚度", "平方克重", "重量"]);
    const drop = {};
    const direct = {};
    for (const [k, arr] of Object.entries(P.attributes || {})) (DIRECT.has(k) ? direct : drop)[k] = arr;
    const ar = await applyAttributesByCandidates(page, drop);
    mark("attributes", { ok: ar.ok, needReview: (ar.needReview || []).map((x) => x.label) });
    mark("direct_attrs", await fillDirectAttrs(page, Object.entries(direct).map(([label, arr]) => ({ label, value: String((arr && arr[0]) || "") }))));
    mark("required_probe", await probeRequiredAttributes(page).catch(() => ({ requiredCount: 0, missing: [] })));

    // ⑤c 运费模板（可选）
    if (freightTemplate) {
      const ft = await setFreightTemplate(page, freightTemplate);
      mark("freight_template", { want: freightTemplate, ok: ft.ok, got: ft.got, options: ft.options });
      if (!ft.ok) fail("freight_template", "freight_template_failed:" + String(ft.got || "unknown"));
    }
    await snap("⑤ 属性");

    // ⑥ 规格表
    const DIMS = P.dimensions || [];
    const V0 = [...new Set((P.skus || []).map((x) => String(x[DIMS[0]] ?? "")))];
    const V1 = [...new Set((P.skus || []).map((x) => String(x[DIMS[1]] ?? "")))];
    const spec = await ensureSpecTable(page, DIMS, [V0, V1]);
    mark("spec_table", { ok: spec.ok, matrix: spec.matrix, rounds: spec.rounds });
    if (!spec.ok) fail("spec_table", "spec_table_failed");

    // ⑦ SKU 填值（CDP 一次优先，失败退 Node 逐行）
    const t7 = Date.now();
    let fr;
    try {
      const cdp = await fillSkuRowsCDP(page, P, { timeoutMs: Math.max(60000, Math.round(timeoutMs * 0.75)) });
      if (cdp && cdp.ok) fr = { ...cdp, method: "cdp_one_shot" };
    } catch (e) {
      fr = null;
    }
    if (!fr) {
      fr = await fillSkuRowsAndVerify(page, P);
      fr.method = "node_stepping";
    }
    fr.wallMs = Date.now() - t7;
    mark("sku_rows", fr);
    await snap("⑦ SKU");

    // ⑧ 预览图
    const colorToFile = {};
    for (const sk of P.skus || []) {
      if (sk[DIMS[0]] && !colorToFile[sk[DIMS[0]]]) colorToFile[sk[DIMS[0]]] = String(sk.preview || "").replace(/\\/g, "/");
    }
    mark("previews", await uploadMissingPreviews(page, P, { colorToFile }));
    mark("previews_verify", await countPreviewCells(page, P).then((c) => ({ total: c.total, withImg: c.withImg, missing: (c.missing || []).length })));

    // ⑨ 参考价
    mark("ref_price", await setRefPrice(page, P.ref_price));

    // ⑨b 详情区复核 / 补传 / 删残留
    let z = await readDetailZone(page);
    const wantDetails = (D.detail_images || []).length;
    if ((z.counter || 0) < wantDetails) {
      await uploadZoneFast(page, "商品详情", 50, D.detail_images || [], { timeoutMs: timeoutMs, waitMs: Math.round(timeoutMs * 0.6) });
      z = await readDetailZone(page);
    }
    if (z.containers > wantDetails) {
      await cleanExtraDetails(page, wantDetails).catch(() => null);
      z = await readDetailZone(page);
    }
    mark("detail_recheck", { counter: z.counter, containers: z.containers, want: wantDetails });
    await snap("⑨ 参考价");

    // ⑩ 终校验
    const vf = await validateForm(page, {
      ...P,
      main_images: D.main_images || [],
      detail_images: D.detail_images || [],
      _assets: { whiteBgExpected: !!whiteBg, videoExpected: !!videoFile },
    });
    mark("validate", { allPass: vf.allPass, anyFail: vf.anyFail, checks: (vf.checks || []).map((c) => c.name + ":" + c.status) });
    await snap("⑩ 终校验");

    out.ok = !!vf.allPass;
    out.phase = "done";
    out.ms = Date.now() - t0;
    out.url = (await page.url()).slice(0, 140);
    return out;
  } catch (e) {
    out.ok = false;
    out.ms = Date.now() - t0;
    out.error = String(e.message || e).slice(0, 240);
    throw Object.assign(new Error(out.error), { fillProductForm: out });
  }
}

// ── 以下纯函数**原样取自插件** pdd_flow.js（无 Playwright 依赖，行为逐字一致）──
export function normalizeTitle(t) {
  return String(t || '').replace(/\s+/g, '').toLowerCase();
}

export function codeSet(skus) {
  return [...new Set((skus || []).map((s) => String(s.code || '').trim()).filter(Boolean))].sort();
}

export function fingerprint(title, skus) {
  return JSON.stringify({ t: normalizeTitle(title), c: codeSet(skus) });
}

export function makeRowFilter(dimValues) {
  const parts = (dimValues || []).filter(Boolean).map((v) =>
    String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  );
  if (!parts.length) return (text) => /请输入/.test(text) || /规格/.test(text);
  const re = new RegExp(parts.join('|'));
  return (text) => re.test(text);
}

export function makeMapRow(dimNames, skuByKey) {
  return (text, inputs) => {
    // locate which excel sku this row belongs to by longest matching dim combo
    let best = null;
    let bestScore = -1;
    for (const [key, sku] of Object.entries(skuByKey)) {
      const parts = key.split('|');
      let score = 0;
      for (const p of parts) {
        if (p && text.includes(p)) score += p.length;
        else { score = -1; break; }
      }
      if (score > bestScore) { bestScore = score; best = { key, sku }; }
    }
    if (!best || bestScore < 0) return null;
    return {
      key: best.key,
      sku: best.sku,
      text,
      stock: inputs[0] ?? '',
      group: inputs[1] ?? '',
      single: inputs[2] ?? '',
      code: inputs.length >= 4 ? inputs[inputs.length - 1] : inputs[3] ?? '',
      inputs,
    };
  };
}

export function buildSkuByKey(skus, dimNames) {
  const map = {};
  for (const sku of skus) {
    const parts = (dimNames || []).map((d) => String(sku[d] ?? '').trim());
    map[parts.join('|')] = sku;
  }
  return map;
}

export function applyCodeTemplate(skus, template, { dims = [] } = {}) {
  if (!template) return skus || [];
  for (const s of skus || []) {
    let code = String(template);
    code = code.replace(/\{(\w+)\}/g, (_, k) => {
      if (k in s && s[k] != null) return String(s[k]);
      if (k === 'length' && s['长度']) return String(s['长度']);
      if (k === 'color' && s['颜色']) return String(s['颜色']);
      if (k === 'size' && s['尺寸']) return String(s['尺寸']);
      if (k === 'tier' && s['等级']) return String(s['等级']);
      if (k === 'd0' && dims[0]) return String(s[dims[0]] ?? '');
      if (k === 'd1' && dims[1]) return String(s[dims[1]] ?? '');
      return '';
    });
    s.code = code;
  }
  return skus;
}

export function evalCodesExact(skus, pageCodes, excelCount, { allowDuplicateCodes = false } = {}) {
  const excelCodes = codeSet(skus);
  const excelCodeList = (skus || [])
    .map((s) => String(s.code || '').trim())
    .filter(Boolean);
  const sharedExcel = new Set(excelCodeList).size !== excelCodeList.length;
  const allowDup = allowDuplicateCodes || sharedExcel;
  const pageSet = new Set(pageCodes);
  const missing = excelCodes.filter((c) => !pageSet.has(c)).length;
  const extra = [...new Set(pageCodes.filter((c) => !excelCodes.includes(c)))].length;
  const dup = pageCodes.filter((c, i) => pageCodes.indexOf(c) !== i).length;
  const dupSet = new Set(pageCodes.filter((c, i) => pageCodes.indexOf(c) !== i));
  const pass =
    missing === 0 &&
    extra === 0 &&
    (allowDup || dup === 0) &&
    pageCodes.length === excelCount;
  return {
    pass,
    missing,
    extra,
    dup: dupSet.size,
    sharedExcel,
    detail: `missing=${missing},extra=${extra},dup=${dupSet.size},shared_excel=${sharedExcel},rows=${pageCodes.length}/${excelCount}`,
  };
}

export function evalCodePerRow(rows, skuByKey) {
  const mismatches = [];
  let checked = 0;
  for (const row of rows || []) {
    const key = row && row.key;
    if (!key) continue;
    const sku = skuByKey[key];
    if (!sku) continue;
    const got = String(row.code ?? '').trim();
    const want = String(sku.code ?? '').trim();
    if (!got) continue;                  // emptiness是 codes_nonempty 的职责
    checked++;
    if (got !== want) mismatches.push({ key, got, want });
  }
  return { pass: mismatches.length === 0 && checked > 0, mismatches, checked };
}

export function dimToken(v) {
  const s = String(v == null ? '' : v);
  const i = s.search(/[*（(【\[]/);
  return i > 0 ? s.slice(0, i) : s;
}

// ───────── 运费模板（与属性下拉同一套逻辑）─────────
// freight-tpl-fns.mjs —— 运费模板：与属性下拉框同一套逻辑（点开 → 文本匹配 → click → 回读）

const LABEL = "运费模板";

const LOCAL = String.raw`
// ★ L5（修复说明）：属性 label 归一化——去「*」、去「重要」前缀、去空白
//   用在**所有**按 label 匹配的地方（填属性、填自带区、validateForm、recon），避免「重要保质期」匹不上「保质期」
const normLabel = (x) => String(x || "").replace(/^[*＊\s]+/, "").replace(/^重要\s*/, "").replace(/\s+/g, "").trim();

const norm = (s) => String(s || "").split(/\s+/).join(" ").trim();
const vis = (e) => !!(e && e.offsetParent);
const rectOf = (e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
const tplLabel = () => [...document.querySelectorAll("label, span, div, a")].find((e) => vis(e) && !e.children.length && norm(e.textContent).replace(/^[*\s]+/, "") === ${JSON.stringify(LABEL)}) || null;
const tplRow = () => {
  const lb = tplLabel();
  if (!lb) return null;
  let n = lb;
  for (let i = 0; i < 8 && n; i++) {
    n = n.parentElement;
    if (!n) break;
    if (n.querySelector('[class*="ST_selectValueSingle"], [class*="selectValue"], select')) return n;
    if (i >= 4) return n;
  }
  return lb.parentElement;
};
const selEl = () => {
  const row = tplRow();
  if (!row) return null;
  return [...row.querySelectorAll('[class*="ST_selectValueSingle"], [class*="selectValue"], select')].filter(vis)[0] || null;
};
const selCenter = () => {
  const s = selEl();
  if (!s) return null;
  s.scrollIntoView({ block: "center" });
  const r = s.getBoundingClientRect();
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), left: Math.round(r.left), bottom: Math.round(r.bottom) };
};
const otherLabel = () => {
  const row = tplRow();
  if (!row) return null;
  return [...row.querySelectorAll("label")].filter(vis).find((e) => norm(e.textContent) === "其他模板") || null;
};
const rowDefaultName = () => {
  const row = tplRow();
  if (!row) return null;
  const t = norm(row.innerText);
  const i = t.indexOf(${JSON.stringify(LABEL)}.replace(/\s+/g, " "));
  if (i < 0) return null;
  const tail = t.slice(i + 4);
  const j = tail.indexOf("推荐");
  return j > 0 ? norm(tail.slice(0, j)) : null;
};
// 只取「贴着运费模板选择框」的那一列下拉项（避免混入品牌等其它下拉）
const panelItems = () => {
  const s = selEl();
  if (!s) return [];
  const b = s.getBoundingClientRect();
  const out = [];
  [...document.querySelectorAll('[class*="cIL_item"], li, [class*="option"], [class*="Option"]')].filter(vis).forEach((e) => {
    const r = e.getBoundingClientRect();
    if (r.top < b.bottom - 34 || r.top > b.bottom + 520) return;
    if (Math.abs(r.left - b.left) > 240) return;
    const t = norm(e.textContent);
    // 排除从其它下拉混进来的单字项（如「无」）
    if (t && t !== "无" && t.length < 60 && !out.includes(t)) out.push(t);
  });
  return out;
};
const panelSpot = () => {
  const s = selEl();
  if (!s) return null;
  const b = s.getBoundingClientRect();
  return { x: Math.round(b.left + 60), y: Math.round(b.bottom + 70) };
};
const scrollPanel = (dy) => {
  const items = [...document.querySelectorAll('[class*="cIL_item"]')].filter(vis);
  let sc = null;
  if (items.length) { let n = items[0]; for (let i = 0; i < 10 && n; i++) { if (n.scrollHeight > n.clientHeight + 8) { sc = n; break; } n = n.parentElement; } }
  if (!sc) return false;
  sc.scrollTop = Math.max(0, sc.scrollTop + dy);
  return true;
};
`;

const S = (body) => `(function(){${LOCAL}\n${body}\n})()`;

export async function ensureFreightOtherMode(page, { attempts = 2 } = {}) {
  for (let i = 1; i <= attempts; i++) {
    const st = await page.evaluate(S(`const s = selEl(); return { hasSel: !!s, other: !!otherLabel(), row: tplRow() ? norm(tplRow().innerText).slice(0, 160) : null };`)).catch(() => ({}));
    if (st.hasSel) return { ok: true, mode: "other", attempt: i };
    if (!st.other) {
      const ex = await page
        .evaluate(`(function(){ const b = [...document.querySelectorAll('span,div,a,button')].filter((e) => e.offsetParent && !e.children.length).find((e) => (e.textContent || '').replace(/\\s+/g, ' ').trim() === '展开修改'); if (!b) return null; b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`)
        .catch(() => null);
      if (ex) { await page.mouse.click(ex.x, ex.y, { label: "expand more service" }); await sleep(1300); continue; }
      return { ok: false, reason: "no_other_label", row: st.row };
    }
    await page.evaluate(S(`const el = otherLabel(); if (el) el.click(); return !!el;`)).catch(() => false);
    await sleep(1200);
  }
  const st = await page.evaluate(S(`return { hasSel: !!selEl() };`)).catch(() => ({}));
  return { ok: !!st.hasSel, mode: st.hasSel ? "other" : "default", attempts };
}

export async function readFreightTemplate(page) {
  return page
    .evaluate(S(`
const s = selEl();
if (s) { const inp = s.querySelector("input"); return { ok: true, mode: "other", value: norm(s.innerText) || (inp ? inp.value : "") }; }
const d = rowDefaultName();
return { ok: !!d, mode: "default", value: d || "" };
`))
    .catch((e) => ({ ok: false, reason: "eval_error:" + String(e.message).slice(0, 60) }));
}

export async function listFreightTemplates(page, { timeoutMs = 15000 } = {}) {
  // ★★ P1-7（问题报告 2026-12-08）：先确认在发品页。
  //   原来不检查，在商品编辑页（goods_detail）上调会报「no_other_label」，
  //   而 pdd_ego_probe_shop 对同一页又返回 hasFreight:true → 调用方无法判断到底是页面不对还是模板不对。
  const _pg = await page
    .evaluate(() => {
      const u = String(location.href);
      const t = (document.body.innerText || '').replace(/\s+/g, ' ');
      const isAdd = /goods_add/i.test(u);
      const isEdit = /goods_detail|goods_edit/i.test(u);
      const hasFreightWord = /运费模板/.test(t);
      return { url: u.slice(0, 120), isAdd, isEdit, hasFreightWord };
    })
    .catch(() => null);
  if (!_pg || !_pg.isAdd) {
    return {
      ok: false,
      reason: 'need_publish_page',
      hint:
        '当前不在发品页（需 goods_add）。' +
        'page=' +
        String((_pg && _pg.url) || '?') +
        ' | url=' +
        String((_pg && _pg.url) || '?') +
        ' | isEdit=' +
        String(!!(_pg && _pg.isEdit)) +
        ' | 页面有「运费模板」字样=' +
        String(!!(_pg && _pg.hasFreightWord)) +
        '。请先进入发品表单（点开某个待发布商品）再查。',
      page: _pg || null,
    };
  }
  const mode = await ensureFreightOtherMode(page);
  if (!mode.ok) return { ok: false, reason: mode.reason || 'no_select', page: _pg };

  const pos = await page.evaluate(S(`return selCenter();`)).catch(() => null);
  if (!pos) return { ok: false, reason: "no_select_pos" };

  // 连续调用时偶发「点了但下拉没弹」，最多再点一次
  let opened = false;
  for (let k = 0; k < 2 && !opened; k++) {
    await dismissOverlays(page).catch(() => {});
    const p2 = (await page.evaluate(S(`return selCenter();`)).catch(() => null)) || pos;
    await page.mouse.click(p2.x, p2.y, { label: "open freight template" });
    await sleep(950);
    const n = await page.evaluate(S(`return panelItems().length;`)).catch(() => 0);
    opened = n > 0;
  }

  const all = [];
    for (let round = 0; round < 8; round++) {
    const items = await page.evaluate(S(`return panelItems();`)).catch(() => []);
    for (const it of items) if (!all.includes(it)) all.push(it);
    const before = all.length;
    await page.evaluate(S(`return scrollPanel(140);`)).catch(() => false);
    await sleep(420);
    if (all.length === before && round > 3) break;
  }
  await page.keyboard.press("Escape").catch(() => {});
  return { ok: all.length > 0, options: all, count: all.length, mode: "other" };
}

export async function setFreightTemplate(page, name, { attempts = 3, settleMs = 900 } = {}) {
  const want = String(name || "").replace(/\s+/g, " ").trim();
  const wantNorm = want.replace(/\s+/g, "");
  if (!want) return { ok: false, reason: "empty_name" };

  const before = await readFreightTemplate(page).catch(() => ({ ok: false }));
  if (before.ok && before.value.replace(/\s+/g, "") === wantNorm) {
    return { ok: true, already: true, got: before.value, mode: before.mode };
  }

  let lastOptions = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const mode = await ensureFreightOtherMode(page);
    if (!mode.ok) return { ok: false, reason: mode.reason || "cannot_switch_mode", got: before.value, mode: mode.mode };

    const pos = await page.evaluate(S(`return selCenter();`)).catch(() => null);
    if (!pos) return { ok: false, reason: "no_select_pos", got: null };

    let opened = false;
    for (let k = 0; k < 2 && !opened; k++) {
      await dismissOverlays(page).catch(() => {});
      const p2 = (await page.evaluate(S(`return selCenter();`)).catch(() => null)) || pos;
      await page.mouse.click(p2.x, p2.y, { label: "open freight template" });
      await sleep(settleMs);
      const n = await page.evaluate(S(`return panelItems().length;`)).catch(() => 0);
      opened = n > 0;
    }

    // 打开下拉后，把虚拟列表逐屏滚一遍，直到目标出现在 DOM 中
    lastOptions = [];
    for (let round = 0; round < 10; round++) {
      const items = await page.evaluate(S(`return panelItems();`)).catch(() => []);
      for (const it of items) if (!lastOptions.includes(it)) lastOptions.push(it);
      if ((lastOptions || []).some((o) => o.replace(/\s+/g, "") === wantNorm)) break;
      const moved = await page.evaluate(S(`return scrollPanel(130);`)).catch(() => false);
      if (!moved) {
        await sleep(420);
        continue;
      }
      await sleep(420);
    }

    // 与属性下拉完全相同的取项方式：整页文本完全匹配 → 取最后一个元素 click
    const clicked = await page
      .evaluate(`(function(){ const norm = (s) => (s || "").replace(/\\s+/g, " ").trim(); const els = [...document.querySelectorAll("*")].filter((el) => el.offsetParent && norm(el.textContent) === norm(${JSON.stringify(want)}) && !/立即体验|换背景/.test(norm(el.textContent))); if (!els.length) return { ok: false }; els[els.length - 1].click(); return { ok: true }; })()`)
      .catch(() => ({ ok: false }));

    if (clicked.ok) {
      await sleep(1300);
      const after = await readFreightTemplate(page).catch(() => ({ ok: false }));
      const got = after.ok ? after.value : null;
      if (!!got && got.replace(/\s+/g, "").includes(wantNorm)) {
        return { ok: true, got, options: lastOptions, mode: after.mode, attempt, how: "direct" };
      }
    }
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(700);
  }

  const final = await readFreightTemplate(page).catch(() => ({ ok: false }));
  const got = final.ok ? final.value : null;
  return { ok: !!(got && got.replace(/\s+/g, "").includes(wantNorm)), got, options: lastOptions, mode: final.mode, how: "failed" };
}

// ───────── 截图（原版 PDD_SHOT：每步留证）─────────
export async function shotPage(page, dir, name, opts = {}) {
  const { fullPage = false } = opts;
  if (!page || typeof page.screenshot !== "function") return { ok: false, reason: "no_page" };
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 15);
  const safe = String(name || "shot").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 60);
  const outDir = String(dir || "shots");
  const file = `${outDir}/${stamp}_${safe}.png`;
  try {
    await page.screenshot({ path: file, fullPage });
    return { ok: true, path: file };
  } catch (e) {
    return { ok: false, reason: String(e.message || e).slice(0, 120), path: file };
  }
}


// ─────────────────────────── 类目侦察（category profile）───────────────────────────
/**
 * 抓取当前发布页/编辑页的「类目资料清单」，用于生成素材包骨架。
 * 返回：{ ok, url, catId, category, attrs[], specTypes[], imageReqs{}, notes[] }
 *  attrs: [{ label, required, control("select"|"text"|"brand"|"other"), placeholder, value, options? }]
 *  说明：属性区是**两列网格**，label 与 input 不同父节点 → 用坐标几何配对（实测唯一稳定方式）。
 */
export async function dumpCategoryProfile(page, { withOptions = false, optionLimit = 40 } = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 页面侧工具：数浮层 / 读指定点附近的下方浮层
  // ★ 只统计「下拉面板类」浮层：页面上有常驻的 absolute/fixed 元素（客服按钮、提示条），
  //   若把它们也算进去，closePops 永远判定「没关干净」→ 所有属性都会被跳过
  const POP_CLASS = /dropdown|Dropdown|options|Options|ST_dropdown|select|Select|popper|Popper|menu|Menu/;
  const POP_COUNT = () =>
    page
      .evaluate((reStr) => {
        const RE = new RegExp(reStr);
        const vis = (e) => !!(e && e.offsetParent);
        const rect = (e) => e.getBoundingClientRect();
        return [...document.querySelectorAll("div,ul")].filter((e) => {
          if (!vis(e)) return false;
          const cs = getComputedStyle(e);
          if (cs.position !== "fixed" && cs.position !== "absolute") return false;
          const r = rect(e);
          if (!(r.width > 80 && r.height > 30)) return false;
          const cls = (e.className || "").toString();
          return RE.test(cls);
        }).length;
      }, POP_CLASS.source)
      .catch(() => 0);

  const readPopupAt = (cx, cy) =>
    page
      .evaluate((tk) => {
        const n = (s) => (s || "").replace(/\s+/g, " ").trim();
        const vis = (e) => !!(e && e.offsetParent);
        const rect = (e) => e.getBoundingClientRect();
        const pops = [...document.querySelectorAll("div,ul")]
          .filter((e) => {
            if (!vis(e)) return false;
            const cs = getComputedStyle(e);
            if (cs.position !== "fixed" && cs.position !== "absolute") return false;
            const r = rect(e);
            if (r.width < 80 || r.height < 30) return false;
            const dy = r.y - tk.cy;
            // ★ 浮层必须紧贴该 input 下方（实测 dy≈18）+ **左边缘对齐**（按 cx/cy 反查该 input 的 left，
            //   用来区分左右两列相邻属性的浮层，否则「工艺」会读到「成分含量」的下拉）
            const inpEl = [...document.querySelectorAll("input")].filter(vis).find((e) => {
              const b = rect(e);
              return Math.abs(b.x + b.width / 2 - tk.cx) < 8 && Math.abs(b.y + Math.min(b.height / 2, 16) - tk.cy) < 22;
            });
            const ix = inpEl ? rect(inpEl).x : null;
            const leftOk = ix != null ? Math.abs(r.x - ix) < 60 : Math.abs(r.x - tk.cx) < 320;
            return dy > -20 && dy < 170 && leftOk;
          })
          .sort((a, b) => Math.abs(rect(a).y - tk.cy) - Math.abs(rect(b).y - tk.cy));
        if (!pops.length) return { count: 0, options: [] };
        const items = [...pops[0].querySelectorAll("li,div,span")]
          .filter((e) => vis(e) && !e.children.length)
          .map((e) => n(e.textContent))
          .filter((t) => t && t.length <= 24 && !/最多选|请选择|暂无|搜索|条数据/.test(t));
        return { count: pops.length, options: [...new Set(items)].slice(0, 80) };
      }, { cx, cy })
      .catch(() => ({ count: 0, options: [] }));

  // 关干净所有浮层（Esc + 点属性区标题当空白），并确认浮层数归零
  const closePops = async () => {
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(200);
      if ((await POP_COUNT()) === 0) return true;
      // 点属性区标题（纯文本，点了不会触发业务）
      const p = await page
        .evaluate(() => {
          const nn = (s) => (s || "").replace(/\s+/g, " ").trim();
          const vis = (e) => !!(e && e.offsetParent);
          const rect = (e) => e.getBoundingClientRect();
          const hs = [...document.querySelectorAll("*")].filter((e) => vis(e) && !e.children.length && nn(e.textContent) === "商品属性");
          hs.sort((a, b) => rect(b).y - rect(a).y);
          if (!hs[0]) return null;
          const r = rect(hs[0]);
          return { x: Math.round(r.x + 30), y: Math.round(r.y + r.height / 2) };
        })
        .catch(() => null);
      if (p) await page.mouse.click(p.x, p.y, { label: "close-pops" }).catch(() => {});
      await sleep(300);
      if ((await POP_COUNT()) === 0) return true;
    }
    return (await POP_COUNT()) === 0;
  };

  // 1) 滚到表单里的「商品属性」标题
  await page
    .evaluate(() => {
      const nn = (s) => (s || "").replace(/\s+/g, " ").trim();
      const vis = (e) => !!(e && e.offsetParent);
      const rect = (e) => e.getBoundingClientRect();
      const hs = [...document.querySelectorAll("*")].filter((e) => vis(e) && !e.children.length && nn(e.textContent) === "商品属性");
      hs.sort((a, b) => rect(b).y - rect(a).y);
      if (hs[0]) {
        hs[0].scrollIntoView({ block: "start" });
        window.scrollBy(0, -100);
      }
    })
    .catch(() => {});
  await sleep(700);

  // 2) 抓属性行（几何法；label 也必须在属性区 y 范围内，避免抓到侧边栏/搜索框文本）
  const base = await page
    .evaluate(() => {
      const n = (s) => (s || "").replace(/\s+/g, " ").trim();
      const vis = (e) => !!(e && e.offsetParent);
      const rect = (e) => e.getBoundingClientRect();
      const all = [...document.querySelectorAll("*")].filter(vis);

      const heads = all.filter((e) => !e.children.length && n(e.textContent) === "商品属性").sort((a, b) => rect(b).y - rect(a).y);
      const specHead = all.filter((e) => !e.children.length && n(e.textContent) === "商品规格").sort((a, b) => rect(b).y - rect(a).y)[0];
      const yTop = heads[0] ? rect(heads[0]).y : 0;
      const ySpec = specHead ? rect(specHead).y : 1e9;

        // ★★ 用平台自己的结构定位（与上架流程 applyAttributesByCandidates 完全一致）：
      //   每个属性行是 [data-testid="beast-core-form-item"][id^="basic.propertys._"]，
      //   label 和 input 在**同一个 form-item** 里 → 天然一一对应，不需要坐标几何配对
      //   （坐标法会把「清洁方式」配到右列「底部材质」的 input，导致读到别人的选项）
      // ★ L6（上架层报告 2026-12-05）：只扫可见会**漏掉条件必填**（如「是否为特殊用途化妆品」需先选其他属性才出现）
      //   → 可见项正常扫，隐藏项也扫一遍并标 hidden:true（供后续二次补捐）
      const _allItems = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')];
      const formItems = _allItems.filter(vis);
      const hiddenItems = _allItems.filter((e) => !vis(e));
      const rows = [];
      for (const item of formItems) {
        const labEl = item.querySelector("label");
        let name = n(labEl ? labEl.innerText : "").replace(/^[*＊]/, "").replace(/^重要\s*/, "").trim();
        if (!name) {
          // 个别行 label 不在 <label> 里 → 用 innerText 的首段（行内第一行短文本）
          const first = [...item.querySelectorAll("*")].find((e) => !e.children.length && n(e.textContent) && n(e.textContent).length <= 14);
          name = first ? n(first.textContent).replace(/^[*＊]/, "").replace(/^重要\s*/, "").trim() : "";
        }
        if (!name || name.length > 16) continue;
        // ★★ 出包报告2 2026-12-09（P0-2）：改成取**全部** input，以便识别复合属性
        //   实测：踢脚线的「尺寸」是**一个 form item 内 3 个输入框**（长 × 宽 × 厚 + mm），
        //   原来 `.find(...)` 只拿第一个（长）→ 宽/厚/单位全丢，出包也只生成 1 列
        const _inps = [...item.querySelectorAll("input")].filter(vis).filter((e) => e.type !== "checkbox" && e.type !== "radio" && e.type !== "file");
        const inp = _inps[0];
        // ★★ v1.1.87（用户 2026-12-05）：没有 <input> 也要记录！
        //   「是否为特殊用途化妆品」是自定义下拉（div），不是原生 input →
        //   原来 `if (!inp) continue;` 把它整个跳过了（不是动态属性，是扫描漏）
        if (!inp) {
          const hasSelect = !!item.querySelector('[class*="select"], [role="combobox"], [class*="Select"]');
          const hasAnyBox = !!item.querySelector('[class*="picker"], [class*="trigger"], [class*="input"]');
          if (!hasSelect && !hasAnyBox) continue;   // 真什么都没有才跳过
          const rawLab2 = n(labEl ? labEl.innerText : "");
          const required2 = /^[*＊]/.test(rawLab2) || /重要/.test(rawLab2) || /isRequired|required/i.test((item.className || "").toString()) || !!item.querySelector('[class*="required"]');
          rows.push({
            itemId: item.id || null,
            label: name,
            required: required2,
            control: "custom_select",
            placeholder: "",
            value: "",
          });
          continue;
        }
        const ph = (inp.placeholder || "").trim();
        const control = /品牌名称搜索/.test(ph) ? "brand" : /请选择/.test(ph) || inp.readOnly ? "select" : ph ? "text" : "other";
        // 必填：form-item 上有 required 标记 / label 前缀带「重要」
        const rawLab = n(labEl ? labEl.innerText : "");
        const required = /^[*＊]/.test(rawLab) || /重要/.test(rawLab) || /isRequired|required/i.test((item.className || "").toString()) || !!item.querySelector('[class*="required" i]');
        // ★★ P0-2：**复合属性**（同一个 form item 内有多个输入框，如「尺寸 = 长 × 宽 × 厚 mm」）
        if (_inps.length > 1) {
          const _subs = _inps.map((i) => String(i.placeholder || "").trim()).filter(Boolean);
          const _txt = n(item.innerText || "");
          const _um = _txt.match(/(?:^|[^a-zA-Z])(mm|cm|m|kg|g|ml|l)(?:$|[^a-zA-Z])/i);
          rows.push({
            itemId: item.id || null,
            label: name,
            required,
            control: "composite",
            subFields: _subs.length ? _subs : _inps.map((_, i) => "f" + (i + 1)),
            unit: _um ? String(_um[1]).toLowerCase() : "",
            placeholder: ph.slice(0, 24),
            value: "",
          });
          continue;
        }
        rows.push({ itemId: item.id || null, label: name, required, control, placeholder: ph.slice(0, 24), value: (inp.value || "").slice(0, 30) });
      }
      // ★ L6：补扫隐藏的属性行（条件必填往往先隐藏）
      for (const item of hiddenItems) {
        try {
          const labEl = item.querySelector('label');
          let name = n(labEl ? labEl.innerText : '').replace(/^[*＊]/, '').replace(/^重要\s*/, '').trim();
          if (!name) {
            const first = [...item.querySelectorAll('*')].find((e) => !e.children.length && n(e.textContent) && n(e.textContent).length <= 14);
            name = first ? n(first.textContent).replace(/^[*＊]/, '').replace(/^重要\s*/, '').trim() : '';
          }
          if (!name || name.length > 16) continue;
          if (rows.some((r) => r.label === name)) continue;
          const inp = [...item.querySelectorAll('input')].find((e) => e.type !== 'checkbox' && e.type !== 'radio' && e.type !== 'file');
          const ph = ((inp && inp.placeholder) || '').trim();
          const rawLab = n(labEl ? labEl.innerText : '');
          const required = /^[*＊]/.test(rawLab) || /重要/.test(rawLab) || /isRequired|required/i.test((item.className || '').toString());
          rows.push({
            itemId: item.id || null,
            label: name,
            required,
            control: /\u8bf7\u9009\u62e9/.test(ph) || (inp && inp.readOnly) ? 'select' : ph ? 'text' : 'other',
            placeholder: ph.slice(0, 24),
            value: '',
            hidden: true,
          });
        } catch (e) {}
      }

      const notes = [];
      const t = n(document.body.innerText);
      for (const kw of ["已自动匹配到相似品属性", "填写属性，获取流量"]) {
        const i = t.indexOf(kw);
        if (i >= 0) notes.push(t.slice(i, i + 80));
      }
      // ★ E（报告 2026-12-04）：原来直接截 240 字的**整段页面文本**（混进「AI素材工具/预览/换一换」等废话）
      //   → 改成从里面**抽结构化字段**：ratio / minPx / maxMB / maxCount / maxSeconds，同时保留 raw
      const _parseImgReq = (raw) => {
        const out = {};
        const ratio = raw.match(/(\d+\s*:\s*\d+(?:\s*(?:\u6216|\/|,|\u3001)\s*\d+\s*:\s*\d+)*)/);
        if (ratio) out.ratio = ratio[1].split(/[\u6216\/,\u3001]/).map((x) => x.replace(/\s+/g, '')).filter(Boolean);
        const px = raw.match(/(?:\u5bbd\u9ad8)?(?:\u5747)?\u5927\u4e8e\s*(\d+)\s*px/i) || raw.match(/\u5c3a\u5bf8\s*(\d+)\s*[x\u00d7]\s*(\d+)/i);
        if (px) out.minPx = Number(px[1]);
        const mb = raw.match(/(\d+(?:\.\d+)?)\s*M\s*B?/i) || raw.match(/\u5927\u5c0f\s*(\d+(?:\.\d+)?)\s*M/i);
        if (mb) out.maxMB = Number(mb[1]);
        const cnt = raw.match(/(?:\u6700\u591a|\u4e0a\u4f20)\s*(\d+)\s*\u5f20/) || raw.match(/\u5df2\u4e0a\u4f20\s*\d+\s*\/\s*(\d+)/);
        if (cnt) out.maxCount = Number(cnt[1]);
        // ★ E（回归报告 2026-12-04）：秒/分钟要统一换算；「A～B」区间要分别取 min/max
        const _toSec = (num, unit) => {
          const v = Number(num);
          if (!Number.isFinite(v)) return null;
          return /\u5206\u949f?/.test(unit || '') ? Math.round(v * 60) : v;
        };
        // 区间：10秒～5分钟 / 10~30秒
        const rng = raw.match(/(\d+(?:\.\d+)?)\s*(\u79d2|\u5206\u949f?)?\s*[\uff5e~\-\u81f3]\s*(\d+(?:\.\d+)?)\s*(\u79d2|\u5206\u949f?)/);
        if (rng) {
          const lo = _toSec(rng[1], rng[2] || rng[4]);
          const hi = _toSec(rng[3], rng[4]);
          if (lo !== null) out.minSeconds = lo;
          if (hi !== null) out.maxSeconds = hi;
        } else {
          // 单值：优先「以内/不超过」后面的时长作 max；否则取第一个
          const mins = [...raw.matchAll(/(\d+(?:\.\d+)?)\s*(\u79d2|\u5206\u949f?)/g)];
          if (mins.length) {
            const cands = mins.map((mm) => ({ s: _toSec(mm[1], mm[2]), raw: mm[0] })).filter((x) => x.s !== null);
            if (cands.length === 1) out.maxSeconds = cands[0].s;
            else if (cands.length > 1) {
              out.minSeconds = Math.min(...cands.map((x) => x.s));
              out.maxSeconds = Math.max(...cands.map((x) => x.s));
            }
          }
        }
        return out;
      };
      const imageReqs = {};
      for (const kw of ["商品轮播图", "商品辅助图", "商品详情", "商品视频", "商品讲解视频", "商详视频"]) {
        const i = t.indexOf(kw);
        if (i < 0) continue;
        // 只取到下一个「标题式小节」为止（避免把整页都带进来）
        const tail = t.slice(i, i + 400);
        const _afterSelf = tail.slice(kw.length);
        const cutAt = _afterSelf.search(/(AI\u7d20\u6750\u5de5\u5177|\u9884\u89c8|\u66f4\u6362|\u4e0a\u4f20\u56fe\u7247\u540e|\u5546\u54c1辅\u52a9\u56fe|\u6807题\u63a8\u8350|\u641c索\u70ed\u8bcd|\u5546\u54c1\u5c5e\u6027|白底图|商品讲解视频|商详视频|商品详情)/);
        const raw = (cutAt > 20 ? tail.slice(0, kw.length + cutAt) : tail.slice(0, 160)).replace(/\s+/g, ' ').trim();
        const parsed = _parseImgReq(raw);
        
        imageReqs[kw] = Object.keys(parsed).length ? { ...parsed, raw } : { raw };
        // ★ E（回归 2026-12-04，P2）：计数器不能靠 raw（raw 会被「预览」等词截断）→ 从**完整 tail** 里找「已上传 x/y 张」
        if (kw === '商品详情' && !imageReqs[kw].maxCount) {
          const cm = tail.match(/\u5df2\u4e0a\u4f20\s*(\d+)\s*\/\s*(\d+)\s*\u5f20/);
          if (cm) imageReqs[kw].maxCount = Number(cm[2]);
          else {
            const cm2 = tail.match(/\u6700\u591a\s*(\d+)\s*\u5f20/);
            if (cm2) imageReqs[kw].maxCount = Number(cm2[1]);
          }
        }
      }
      const m = t.match(/商品分类\s*([^\n]{0,60})修改分类/);
      return { url: location.href.slice(0, 200), category: m ? m[1].trim() : null, attrs: rows, notes, imageReqs, hasSpecBlock: !!specHead };
    })
    .catch((e) => ({ err: String(e.message || e).slice(0, 120), attrs: [] }));

  const out = {
    ok: !!base && Array.isArray(base.attrs) && base.attrs.length > 0,
    url: base.url || null,
    catId: (String(base.url || "").match(/[?&]id=(\d+)/) || [])[1] || null,
    goodsId: (String(base.url || "").match(/[?&]goods_id=(\d+)/) || [])[1] || null,
    category: base.category || null,
    attrs: base.attrs || [],
    notes: base.notes || [],
    imageReqs: base.imageReqs || {},
    hasSpecBlock: !!base.hasSpecBlock,
    specTypes: [],
  };

  // 3) 逐属性点开读选项
  //   核心判据：**不依赖"关干净"**，而是「点开前把每个下拉面板的内容快照下来，点开后再比一次，
  //   内容发生变化/新出现的那个浮层 = 本次点击打开的」 —— 这样即使上一个面板还挂着也不会串位。
  if (withOptions && optionLimit > 0) {
    const snap = () =>
      page
        .evaluate((reStr) => {
          const RE = new RegExp(reStr);
          const vis = (e) => !!(e && e.offsetParent);
          const rect = (e) => e.getBoundingClientRect();
          return [...document.querySelectorAll("div,ul")]
            .filter((e) => {
              if (!vis(e)) return false;
              const cs = getComputedStyle(e);
              if (cs.position !== "fixed" && cs.position !== "absolute") return false;
              const r = rect(e);
              if (!(r.width > 80 && r.height > 30)) return false;
              return RE.test((e.className || "").toString());
            })
            .map((e) => {
              const r = rect(e);
              const txt = [...e.querySelectorAll("li,div,span")]
                .filter((x) => vis(x) && !x.children.length)
                .map((x) => (x.textContent || "").replace(/\s+/g, " ").trim())
                .filter(Boolean)
                .slice(0, 20)
                .join("|");
              return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), txt };
            });
        }, POP_CLASS.source)
        .catch(() => []);

    let done = 0;
    for (const row of out.attrs) {
      if (done >= optionLimit) break;
      if (row.control !== "select" && row.control !== "brand") continue;
      done += 1;
      row.options = [];
      row.skipped = null;

      // ★★ 侦察是只读的：**必须确认页面上没有打开的下拉**再点，否则下一次点击会点到上一个下拉的选项上（把值选进表单）
      const hasDropdown = () =>
        page
          .evaluate(() => {
            const vis = (e) => !!(e && e.offsetParent);
            const rect = (e) => e.getBoundingClientRect();
            const P = [...document.querySelectorAll("div,ul")].filter((e) => {
              if (!vis(e)) return false;
              const cs = getComputedStyle(e);
              if (cs.position !== "fixed" && cs.position !== "absolute") return false;
              const r = rect(e);
              if (!(r.width > 120 && r.height > 40)) return false;
              const cls = (e.className || "").toString();
              if (!/dropdown|Dropdown|ST_|popper|Popper|options|Options/.test(cls)) return false;
              // 面板里要有多个短文本项才算“下拉在开”
              const items = [...e.querySelectorAll("li,div,span")].filter((x) => vis(x) && !x.children.length && (x.textContent || "").trim().length > 0 && (x.textContent || "").trim().length <= 24);
              return items.length >= 2;
            });
            return P.length;
          })
          .catch(() => 0);
      const closeDropdowns = async () => {
        for (let i = 0; i < 4; i++) {
          if ((await hasDropdown()) === 0) return true;
          await page.keyboard.press("Escape").catch(() => {});
          await sleep(250);
          if ((await hasDropdown()) === 0) return true;
          // Esc 不生效 → 点页面顶部空白安全区（那里没有可点选项）
          await page.mouse.click(300, 95, { label: "close-dropdown-safe" }).catch(() => {});
          await sleep(300);
        }
        return (await hasDropdown()) === 0;
      };
      const safeToClick = await closeDropdowns();
      if (!safeToClick) {
        row.skipped = "dropdown_stuck";
        continue;
      }

      // ★ 定位目标 input 并**打标**：下一步点击后要校验「焦点是否真的落在它身上」
      // ★★ 按 form-item 的 id 精确定位（实测按 label 找行会把「清洁方式」也定位到「底部材质」那一行 → 同一 input 被点两次）
      const pos = await page
        .evaluate((tk) => {
          const vis = (e) => !!(e && e.offsetParent);
          const rect = (e) => e.getBoundingClientRect();
          let item = tk.itemId ? document.getElementById(tk.itemId) : null;
          if (item && !item.offsetParent) item = null;
          if (!item) {
            // 兜底：按 label 精确匹配 form-item 的 <label>
            const n = (s) => (s || "").replace(/\s+/g, " ").trim();
            const items = [...document.querySelectorAll('[data-testid="beast-core-form-item"][id^="basic.propertys."]')].filter(vis);
            item = items.find((it) => {
              const lab = it.querySelector("label");
              return lab && n(lab.innerText).replace(/^[*＊]/, "").replace(/^重要\s*/, "").trim() === tk.label;
            }) || null;
          }
          if (!item) return null;
          const inp = [...item.querySelectorAll("input")].filter(vis).find((e) => e.type !== "checkbox" && e.type !== "radio" && e.type !== "file");
          if (!inp) return null;
          document.querySelectorAll('input[data-ego-opt="1"]').forEach((e) => e.removeAttribute("data-ego-opt"));
          inp.setAttribute("data-ego-opt", "1");
          inp.scrollIntoView({ block: "center" });
          const r = inp.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), itemId: item.id || null };
        }, { itemId: row.itemId, label: row.label })
        .catch(() => null);
      if (!pos) {
        row.skipped = "no_input";
        continue;
      }
      await sleep(300);

      // ★ 点击前记录「该位置上已有的浮层内容」——用来判断点击后浮层是否真的换了（防止读到上一个属性的残留面板）
      const prevTxt = (await readPopupAt(pos.x, pos.y).catch(() => ({ options: [] }))).options.join("|");
      // ★ 只点一次（侦察只读，绝不重复点 → 避免点到选项把值选进表单）
      await page.mouse.click(pos.x, pos.y, { label: "opt:" + row.label }).catch(() => {});
      await sleep(600);

      // ★ 读浮层：几何判据（紧贴 input 下方 dy∈[-20,170] + 左边缘对齐），轮询等它出现。
      //   实测「清洁方式」点开后浮层就在 input 正下方（dy≈18、左边缘差 9px），内容为
      //   吸尘/干洗/可手洗/可机洗 —— 之前用「内容差异」判据会把残留面板误算成本次，导致串位。
      let got = [];
      let stale = false;
      const dl2 = Date.now() + 3200;
      while (Date.now() < dl2) {
        await sleep(250);
        const cand = await readPopupAt(pos.x, pos.y);
        if (!cand.options.length) continue;
        const txt = cand.options.join("|");
        // 与点击前完全相同 → 这是上一个属性的残留面板，不算本次结果
        if (prevTxt && txt === prevTxt) {
          stale = true;
          continue;
        }
        got = cand.options.filter((s) => !/最多选|请选择|暂无|搜索|条数据/.test(s));
        break;
      }
      row.options = got;
      if (!got.length) row.skipped = stale ? "stale_popup" : "no_options";
      // ★ 侦察只读：只用 Esc 关闭浮层，绝不点任何选项
      await page.keyboard.press("Escape").catch(() => {});
    }
  }

  // 4) 规格类型枚举（平台通用列表）
  //    链路（照 setSpecType）：点「添加规格类型」→ 等「规格类型1」出现 → 点其 selectValue 容器 → 等 [role="option"] → 读
  //    ⚠️ 实测偶发失败（按钮点空/下拉没弹）→ 全程用 waitUntil 检测 + 最多 2 轮重试，不靠固定 sleep
  if (out.hasSpecBlock) {
    const readSpecTypes = async () => {
      // 4.0 ★ 先刷新页面到干净状态：前面的属性抓取点了 18 次下拉，页面可能残留遮罩/焦点，
      //     直接点「添加规格类型」会无效（实测）
      await sleep(400); // 侦察不刷新页面（改为等待）
      await waitUntil(
        async () =>
          page
            .evaluate(() => {
              const n = (s) => (s || "").replace(/\s+/g, " ").trim();
              return [...document.querySelectorAll("*")].some((e) => e.offsetParent && !e.children.length && n(e.textContent) === "商品规格");
            })
            .catch(() => false),
        { timeoutMs: 20000, intervalMs: 400, label: "form-ready-after-reload" },
      ).catch(() => null);
      await sleep(600);

      // ★ B1：先读页面**已有的**规格类型值（很多类目进页面就白给了「尺寸/款式」）
      //   这比"点按钮读枚举"更可靠，也能区分「平台没有规格类型」和「我没抓到」
      const existingTypes = await page
        .evaluate(() => {
          const vis = (e) => !!(e && e.offsetParent);
          return [...document.querySelectorAll('input[placeholder^="规格类型"]')]
            .filter(vis)
            .map((e) => String(e.value || '').trim())
            .filter(Boolean);
        })
        .catch(() => []);
      if (existingTypes.length) {
        out.specTypesSource = 'existing';
        console.log('[侦察] 页面已有规格类型 =', existingTypes.length, JSON.stringify(existingTypes));
      }

      // 4.1 先数一下现有的「规格类型N」输入框（页面可能已经有 1 个 → 判定要用「数量增加」而不是「存在」）
      const countTypes = () =>
        page
          .evaluate(() => [...document.querySelectorAll('input[placeholder^="规格类型"]')].filter((e) => e.offsetParent).length)
          .catch(() => 0);
      const before = await countTypes();
      // 4.2 滚到规格区并点按钮（DOM click 比坐标稳：坐标会因滚动落空）
      const clicked = await page
        .evaluate(() => {
          const n = (s) => (s || "").replace(/\s+/g, " ").trim();
          const vis = (e) => !!(e && e.offsetParent);
          // ★ B1：按钮不一定是 <button>（实测有 <p class="title">）→ 放宽到任意可点元素
          const cands = [...document.querySelectorAll("button,p,span,a,div")].filter(
            (e) => vis(e) && !e.children.length && /添加规格类型/.test(n(e.textContent)),
          );
          const b = cands[0];
          if (!b) return null;
          b.scrollIntoView({ block: "center" });
          b.click();
          return n(b.textContent);
        })
        .catch(() => null);
      if (!clicked) {
        // ★ B1：没有「添加规格类型」按钮时——如果页面已有规格类型，直接把已有值当结果
        // ★ 4.7（跨类目报告 2026-12-04）：区分「没有添加按钮」和「也没有已有类型」
        if (existingTypes.length) {
          out.specTypesSource = 'existing_no_button';
          console.log('[侦察] 规格类型枚举：找不到「添加规格类型」按钮，但页面已有 ' + existingTypes.length + ' 个类型 ' + JSON.stringify(existingTypes) + ' → 用已有值');
          return existingTypes;
        }
        out.specTypesSource = 'button_not_found';
        console.log('[侦察] 规格类型枚举：既没「添加规格类型」按钮、页面也没已有类型 → 返回空（该类目不支持自建规格类型）');
        return [];
      }
      // 4.3 等**类型输入框数量增加**（最多 6s）
      const appeared = await waitUntil(
        async () => ((await countTypes()) > before ? true : false),
        { timeoutMs: 6000, intervalMs: 250, label: "spec-type-input-added" },
      ).catch(() => null);
      if (!appeared || !appeared.value) {
        // 没有新增：页面本来就有类型框（before>0）→ 直接用它测
        const now = await countTypes();
        if (now === 0) {
          if (existingTypes.length) return existingTypes;
          out.specTypesSource = 'no_type_input';
          console.log('[侦察] 规格类型枚举：点按钮后没出现类型输入框 → 返回空');
          return [];
        }
      }
      // 4.3 点开该类型下拉（容器 ST_selectValueSingle）
      await page
        .evaluate(() => {
          const all = [...document.querySelectorAll('input[placeholder^="规格类型"]')].filter((e) => e.offsetParent);
          const inp = all[all.length - 1] || null;   // 新增的那个（最后一个）
          if (!inp) return null;
          let cur = inp;
          for (let i = 0; i < 8 && cur; i++) {
            const cls = String(cur.className || "");
            if (/ST_selectValueSingle|selectValue|ST_select/i.test(cls)) {
              cur.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
              cur.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
              cur.click();
              return "container";
            }
            cur = cur.parentElement;
          }
          inp.click();
          return "input";
        })
        .catch(() => null);
      // 4.4 等 role=option 出现（最多 4s）
      const optWait = await waitUntil(
        async () =>
          page
            .evaluate(() => {
              const vis = (e) => !!(e && e.offsetParent);
              // ★ B2：只读「规格类型」下拉自己的浮层，避免读到上一条属性（如风格）下拉的残留
              const inp = [...document.querySelectorAll('input[placeholder^="规格类型"]')].filter(vis).pop();
              let scope = document;
              if (inp) {
                const ir = inp.getBoundingClientRect();
                const panels = [...document.querySelectorAll('div,ul')].filter((e) => {
                  if (!vis(e)) return false;
                  const cs = getComputedStyle(e);
                  if (cs.position !== 'fixed' && cs.position !== 'absolute') return false;
                  const r = e.getBoundingClientRect();
                  if (!(r.width > 80 && r.height > 40)) return false;
                  if (!e.querySelector('[role="option"]')) return false;
                  // 紧贴 input 下方 + 左边缘大致对齐
                  return r.y >= ir.y - 20 && r.y <= ir.bottom + 170 && Math.abs(r.x - ir.x) <= 320;
                });
                if (panels.length) {
                  panels.sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y);
                  scope = panels[0];
                }
              }
              const list = [...scope.querySelectorAll('[role="option"]')]
                .filter(vis)
                .map((e) => (e.textContent || "").replace(/\s+/g, " ").trim())
                .filter(Boolean);
              return list.length ? [...new Set(list)].slice(0, 80) : null;
            })
            .catch(() => null),
        { timeoutMs: 4000, intervalMs: 250, label: "spec-type-options" },
      ).catch(() => null);
      return (optWait && Array.isArray(optWait.value) ? optWait.value : []) || [];
    };

    for (let attempt = 1; attempt <= 2 && (!out.specTypes || !out.specTypes.length); attempt++) {
      try {
        await page.keyboard.press("Escape").catch(() => {});
        await sleep(300);
        out.specTypes = await readSpecTypes();
        await page.keyboard.press("Escape").catch(() => {});
        if (out.specTypes.length) {
          console.log("[侦察] 规格类型枚举 =", out.specTypes.length, "项（第 " + attempt + " 轮）");
          break;
        }
        // 第一轮没拿到 → 刷新页面重来（撤销可能已加的类型框）
        await sleep(400); // 侦察不刷新页面（改为等待）
        await sleep(2500);
        // 刷新后表单要重新滚到规格区（勾一下 hasSpecBlock 仍在）
      } catch (e) {
        console.log("[侦察] 规格类型枚举失败：", String(e.message || e).slice(0, 80));
      }
    }
    // 只读：撤销添加的类型框
    await sleep(400); // 侦察不刷新页面（改为等待）
    await sleep(1200);
  }
  return out;
}
