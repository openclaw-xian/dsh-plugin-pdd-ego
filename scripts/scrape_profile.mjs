// scrape_profile.mjs —— 类目侦察：给 space + 类目路径 → 输出 category-profile.json
// 用法：ego-browser nodejs -e "globalThis.__PROFILE={spaceId,cat,keyword,withOptions,out,img}; await import('file:///<本插件>/scripts/scrape_profile.mjs')"
import * as flow from './pdd_flow_ego.mjs';
import { existsSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const CFG = globalThis.__PROFILE || {};
// ★ B14：space 0 是合法 id，不能被 `|| 15` 吞掉（旧写法会把 space 0 静默替换成 15）
const SPACE = CFG.spaceId != null && String(CFG.spaceId).trim() !== '' ? Number(CFG.spaceId) : 0;
const CAT = String(CFG.cat || '居家布艺 > 地毯 > 酒店地毯/商用地毯/户外地毯/办公地毯');
// ★ C2（报告 2026-12-04）：只给叶子名（如 "墙贴"）无法唯一定位类目 → 直接报错，不进流程
{
  const _segs = CAT.split('>').map((x) => x.trim()).filter(Boolean);
  if (_segs.length < 2) {
    console.log('[侦察] ❌ cat_too_short: 需要完整路径（如 "居家饰品 > 贴饰 > 背景墙贴"），当前只有 ' + _segs.length + ' 段: ' + CAT);
    // ★ 4.1（跨类目报告 2026-12-04）：失败路径也要关掉临时标签页

    try { if (globalThis.__MADE_NEW_PAGE && page) await page.close(); } catch (e) {}

    process.exit(2);
  }
}
const KEYWORD = String(CFG.keyword || '');
const WITH_OPTIONS = CFG.withOptions !== false;
const OUT_DIR = String(CFG.out || path.join(os.homedir(), 'ego-pdd', 'category-profiles'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 临时主图（只用于走到表单）
let img = null;
// ★ 不再写死本机路径：优先 CFG.img（单张），其次 CFG.imgDir（目录里取第一张）
if (CFG.img) img = String(CFG.img);
if (!img && CFG.imgDir) {
  const d = String(CFG.imgDir);
  if (existsSync(d)) {
    const f = readdirSync(d).filter((x) => /\.(jpg|jpeg|png)$/i.test(x)).sort()[0];
    if (f) img = path.join(d, f);
  }
}
if (!img) {
  // ★★ B-3（出包问题报告 2026-12-09）：**没传图时用内置占位图，不再报错**
  //   原来强制要求传 img/imgDir → MCP 工具没暴露这两个参数→ 按工具调用必失败
  //   这张图只用于「让页面能过主图校验」，真正上架不会用它
  const _ph = fileURLToPath(new URL('./assets/probe-placeholder.png', import.meta.url));
  if (existsSync(_ph)) {
    img = _ph;
    console.log('[侦察] 未传 img/imgDir → 使用内置占位图:', _ph);
  } else {
    throw new Error(
      '找不到临时主图（用于进表单）：请传 globalThis.__PROFILE.img=<图片绝对路径> 或 imgDir=<图片目录>',
    );
  }
}

const task = await claimTaskSpace(SPACE).catch(() => takeOverTaskSpace(SPACE));
const tabs = await task.tabs();
const active = tabs.find((t) => t.active) || tabs[0];
let page = active.label ? task.page(active.label) : await task.adopt(active.page);  // B5: 允许切到新标签页
await flow.dismissOverlays(page).catch(() => {});

console.log('[侦察] 打开发布页');
// ★ B5：如果当前标签页停在「已选好类目的发品表单」（可能是用户未保存的草稿），
//   不要导航走它 → 新开一个标签页做侦察
try {
  const isDraft = await page
    .evaluate(() => {
      const u = String(location.href);
      if (!u.includes('goods_add')) return false;
      const t = document.body.innerText || '';
      // 有已填标题/已传图/有属性区 → 视为草稿页
      const hasTitle = [...document.querySelectorAll('input')].some((i) => /商品标题/.test(i.placeholder || '') && (i.value || '').length > 4);
      const hasAttr = t.includes('商品属性');
      return hasTitle || hasAttr;
    })
    .catch(() => false);
  if (isDraft) {
    console.log('[侦察] 当前标签页是发品草稿 → 新开标签页做侦察（不覆盖用户的草稿）');
    const np = await task.newPage().catch(() => null);
    if (np) {
      page = np;
      globalThis.__MADE_NEW_PAGE = true;   // ★ F：记下是我们新建的，结束时关掉
    }
  }
} catch (e) {}

// ★ B11：页面挂死（evaluate 超时）时 task.newPage() 重开，不直接卡死
try {
  await page.evaluate(() => 1);
} catch (e) {
  console.log('[侦察] 当前页面无响应（' + String(e.message || e).slice(0, 60) + '）→ 新开标签页');
  const np = await task.newPage().catch(() => null);
  if (np) page = np;
}

await flow.openPublishPage(task, page).catch((e) => console.log('open err', String(e.message).slice(0, 100)));
await sleep(1500);
await flow.dismissOverlays(page).catch(() => {});

// 若已在表单页（有类目），直接抓
let onForm = await page.evaluate(() => location.href.includes('goods_add') && document.body.innerText.includes('商品属性'));
if (!onForm) {
  console.log('[侦察] 上传临时主图 / 填标题 / 选类目');
  await flow.uploadMainImages(page, [img], { fireAndGo: true }).catch((e) => console.log('main err', String(e.message).slice(0, 80)));
  await flow.fillTitle(page, '类目侦察临时标题请勿发布').catch(() => {});
  await flow.openManualCategoryPicker(page).catch(() => {});
  await sleep(1000);
  const sc = await flow.searchCategory(page, CAT, { keyword: KEYWORD, confirm: true }).catch((e) => ({ err: String(e.message).slice(0, 100) }));

// ★ C3（报告 2026-12-04）：选类目失败就**立即中止**，
//   否则会对当前页面（上一个类目的表单）dump，写出脏 profile（ok:true 但类目是错的）
if (!sc || sc.ok !== true) {
  console.log('[侦察] ❌ 选类目失败，中止（不写 profile）:', JSON.stringify(sc).slice(0, 200));
  // ★ 4.1（跨类目报告 2026-12-04）：失败路径也要关掉临时标签页

  try { if (globalThis.__MADE_NEW_PAGE && page) await page.close(); } catch (e) {}

  process.exit(3);
}
  console.log('[侦察] 类目 =', JSON.stringify(sc).slice(0, 200));
  // fix: 必须把类目路径传进去，否则「推荐使用以下分类」面板里找不到目标叶子卡
  const nx = await flow.goNextToForm(page, { cat: CAT }).catch((e) => ({ err: String(e.message).slice(0, 100) }));
  console.log('[侦察] 进表单 =', JSON.stringify(nx).slice(0, 160));
  await sleep(2500);
  await flow.dismissOverlays(page).catch(() => {});
}

console.log('[侦察] 抓取类目资料（withOptions=' + WITH_OPTIONS + '）...');
// ★★ v1.1.89（用户 2026-12-05：「是填了产地之后才出现的」）
//   侦察时属性全空 → 动态必填项（如「是否为特殊用途化妆品」）**不渲染** → 抓不到
//   正解：先把页面上所有下拉**选第一个选项**（模拟真实填写）→ 再抓属性
{
  const prefill = await flow
    .prefillDropdownsForRecon(page)
    .catch((e) => ({ ok: false, err: String(e.message).slice(0, 100) }));
  console.log('[侦察] 预填下拉（为了触发动态属性）=', JSON.stringify(prefill).slice(0, 300));
  await new Promise((r) => setTimeout(r, 1200));
}

const prof = await flow.dumpCategoryProfile(page, { withOptions: WITH_OPTIONS, optionLimit: 40 });

// ★ B6：dump 出来的类目必须和传入的一致（防止连续侦察时张冠李戴）
{
  const want = String(CAT || '').replace(/\s*>/g, ' > ').trim();
  const got = String(prof.category || '').replace(/\s*>/g, ' > ').trim();
  // ★ B6：平台返回的类目串通常不含顶级类目（如「家纺家具家装 >」），而用户传路径常带。
  //   所以用「后缀/叶子匹配」而不是全串相等：只要一方是另一方的后缀（按 > 切段）就算一致。
  const _seg = (x) => String(x || '').replace(/\s*>/g, ' > ').split('>').map((p) => p.trim()).filter(Boolean);
  const _isSuffix = (a, b) => {
    const A = _seg(a);
    const B = _seg(b);
    if (!A.length || !B.length) return false;
    const n2 = Math.min(A.length, B.length);
    for (let i = 1; i <= n2; i++) {
      if (A[A.length - i] !== B[B.length - i]) return false;
    }
    return true;
  };
  const _consistent = want === got || _isSuffix(want, got);
  if (want && got && !_consistent) {
    const err = 'category_mismatch_on_recon: want=' + want + ' got=' + got;
    console.log('[侦察] ❌ ' + err);
    prof.reconError = err;
  } else if (want && got) {
    console.log('[侦察] 类目一致性 OK:', got);
  }
}

// 5) 自带规格区探测（只读：dimNames/dimValues 传空 → 只探测不填值）
try {
  // ★ 先滚到「商品规格」标题：不滚的话 block 会往上找到整个表单容器，扫到 SKU 表的「全屏编辑/已启用」等噪声
  await page
    .evaluate(() => {
      const vis = (e) => !!(e && e.offsetParent);
      const t = [...document.querySelectorAll('*')]
        .filter((e) => vis(e) && !e.children.length && (e.textContent || '').replace(/\s+/g, ' ').trim() === '商品规格')
        .sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y)[0];
      if (t) t.scrollIntoView({ block: 'center' });
    })
    .catch(() => {});
  await new Promise((r) => setTimeout(r, 800));
  const bz = await flow.fillCatalogBuiltinZones(page, [], [], {}, {}, {}).catch(() => null);
  if (!prof.builtinZones || !prof.builtinZones.length) {
    // ★ L7（修复说明）：保留 unitOptions / numeric（之前这里把它们丢了）
    prof.builtinZones = ((bz && bz.probe) || []).map((z) => ({
      label: z.label,
      shape: z.shape,
      ph: z.ph || [],
      ...(Array.isArray(z.unitOptions) && z.unitOptions.length ? { unitOptions: z.unitOptions } : {}),
      ...(z.numeric ? { numeric: true } : {}),
    }));
  }
  console.log('[侦察] 自带规格区 =', (prof.builtinZones || []).length, JSON.stringify((prof.builtinZones || []).map((z) => z.label)));
} catch (e) {
  prof.builtinZones = [];
}

mkdirSync(OUT_DIR, { recursive: true });
// ★ B10：只用类目路径 hash（catId 实测是每次新建的草稿 id，不稳定，不进文件名）
const fname = 'cat-' + createHash('md5').update(String(CAT || '')).digest('hex').slice(0, 8) + '.json';
const fpath = OUT_DIR + '/' + fname;
writeFileSync(fpath, JSON.stringify(prof, null, 2), 'utf8');

console.log('[侦察] 结果 = ' + fpath);
console.log('[侦察] 摘要 =', JSON.stringify({
  catId: prof.catId,
  category: prof.category,
  attrCount: prof.attrs.length,
  withOptions: prof.attrs.filter((a) => a.options && a.options.length).length,
  specTypes: prof.specTypes.length,
  hasSpecBlock: prof.hasSpecBlock,
}));
console.log('[侦察] 属性列表 =');
for (const a of prof.attrs) {
  console.log('   - ' + a.label + ' [' + a.control + '] ph=' + a.placeholder + (a.options ? ' opts=' + a.options.length : ''));
}

// ★ F（回归报告 2026-12-04）：侦察用的临时标签页要关掉（只关我们自己新建的）
try {
  if (globalThis.__MADE_NEW_PAGE && page) {
    await page.close();
    console.log('[侦察] 已关闭侦察用的临时标签页');
  }
} catch (e) {}
