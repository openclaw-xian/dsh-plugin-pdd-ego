/**
 * 单规格（只有 1 个规格维度）填值 · 独立模块
 *
 * 为什么单独一个文件：
 *   pdd_flow_ego.mjs 的 fillSkuRowsAndVerify 是按「两个维度」拼行键（`值1|值2`）写死的，
 *   单维表只有「值」一列，硬改那个函数会波及所有双维商品（实测越改越坏）。
 *   所以单规格走这里，**完全不碰原文件**。
 *
 * 用法（在 run_listing_ego.mjs 里）：
 *   import { fillSkuRowsSingle, validateSingleSpec } from './single_spec_ego.mjs';
 *   if (DIM_PAGE.length === 1) {
 *     const fr = await fillSkuRowsSingle(page, P);
 *     if (!fr.ok) throw new Error('sku_fill_failed_single');
 *   }
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 读单维 SKU 表的表头 + 行（只读） */
export async function readSingleSpecTable(page) {
  return page.evaluate(() => {
    const n = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const vis = (e) => !!(e && e.offsetParent);

    // 找 SKU 表：有 tbody tr 且含「库存」字样的表格
    const tables = [...document.querySelectorAll('table')].filter((t) => vis(t) && t.querySelector('tbody tr'));
    let table = null;
    for (const t of tables) {
      const txt = n(t.innerText);
      if (/库存/.test(txt) && /拼单价|单买价/.test(txt)) {
        table = t;
        break;
      }
    }
    if (!table) return { ok: false, why: 'no_sku_table' };

    // 表头（thead 最后一行 th/td）
    const headRows = [...table.querySelectorAll('thead tr')].filter(vis);
    const headEls = headRows.length ? [...headRows[headRows.length - 1].children] : [];
    const heads = headEls.map((e) => n(e.innerText));

    const colOf = (kw) => heads.findIndex((h) => h.includes(kw));
    const cols = {
      stock: colOf('库存'),
      group: colOf('拼单价'),
      single: colOf('单买价'),
      code: colOf('规格编码') >= 0 ? colOf('规格编码') : colOf('商品编码'),
    };
    // 维度列 = 表头里既不是必备列、也不是预览图/状态的那一列（单维只有 1 个）
    const skipKw = ['库存', '拼单价', '单买价', '规格编码', '商品编码', '预览图', '状态'];
    const dimCols = heads.map((h, i) => ({ h, i })).filter((x) => x.h && !skipKw.some((k) => x.h.includes(k))).map((x) => x.i);

    const rows = [...table.querySelectorAll('tbody tr')].filter(vis).map((tr, ri) => {
      const tds = [...tr.children];
      const val = (ci) => {
        if (ci == null || ci < 0 || !tds[ci]) return '';
        const inp = tds[ci].querySelector('input');
        return inp ? String(inp.value ?? '') : n(tds[ci].innerText);
      };
      return {
        ri,
        dims: dimCols.map((ci) => val(ci)),
        stock: val(cols.stock),
        group: val(cols.group),
        single: val(cols.single),
        code: val(cols.code),
      };
    });

    return { ok: true, heads, cols, dimCols, rows, rowCount: rows.length };
  });
}

/** 单维填值 + 读回 */
export async function fillSkuRowsSingle(page, P, { rounds = 2 } = {}) {
  const dimNames = P.dimensions || [];
  const skus = P.skus || [];
  if (dimNames.length !== 1) return { ok: false, why: 'not_single', dims: dimNames };
  const d0 = dimNames[0];

  for (let round = 1; round <= rounds; round++) {
    const t = await readSingleSpecTable(page).catch(() => null);
    if (!t || !t.ok) return { ok: false, why: (t && t.why) || 'read_failed', round };

    // 行匹配：页面行的维度值 vs sku[d0]
    const want = new Map();
    for (const s of skus) {
      const k = String(s[d0] ?? '').trim();
      if (k) want.set(k, s);
    }
    const matched = [];
    for (const r of t.rows) {
      const pageKey = String(r.dims[0] ?? '').trim();
      // 页面值可能带后缀（如「2*3米【xxx】」）→ 前缀包含匹配
      let hit = want.get(pageKey);
      if (!hit) {
        for (const [k, s] of want) {
          if (pageKey.includes(k) || k.includes(pageKey)) {
            hit = s;
            break;
          }
        }
      }
      if (hit) matched.push({ row: r, sku: hit });
    }
    if (!matched.length) return { ok: false, why: 'no_row_matched', round, heads: t.heads, rows: t.rows.length };

    // 填值（页面内一次性用 native setter + input/change 事件）
    const res = await page
      .evaluate(
        (items, cols) => {
          const setv = (el, v) => {
            const d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
            d.set.call(el, String(v));
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
          };
          const table = [...document.querySelectorAll('table')].filter((x) => x.offsetParent && x.querySelector('tbody tr') && /库存/.test(x.innerText))[0];
          if (!table) return { ok: false, why: 'no_table' };
          const trs = [...table.querySelectorAll('tbody tr')].filter((x) => x.offsetParent);
          let wrote = 0;
          for (const it of items) {
            const tr = trs[it.ri];
            if (!tr) continue;
            const tds = [...tr.children];
            const put = (ci, v) => {
              if (ci == null || ci < 0 || !tds[ci] || v == null || v === '') return;
              const inp = tds[ci].querySelector('input');
              if (!inp) return;
              setv(inp, v);
              wrote++;
            };
            put(cols.stock, it.stock);
            put(cols.group, it.group);
            put(cols.single, it.single);
            put(cols.code, it.code);
          }
          return { ok: true, wrote };
        },
        matched.map((m) => ({ ri: m.row.ri, stock: m.sku.stock, group: m.sku.group_price, single: m.sku.single_price, code: m.sku.code })),
        t.cols,
      )
      .catch((e) => ({ ok: false, why: String(e.message).slice(0, 80) }));

    await sleep(900);

    // 读回校验
    const t2 = await readSingleSpecTable(page).catch(() => null);
    if (!t2 || !t2.ok) return { ok: false, why: 'verify_read_failed', round };
    const norm = (x) => String(x ?? '').trim();
    const got = new Map(t2.rows.map((r) => [norm(r.dims[0]), r]));
    let okCount = 0;
    const bad = [];
    for (const m of matched) {
      const k = norm(m.row.dims[0]);
      const r = got.get(k);
      if (!r) {
        bad.push({ key: k, why: 'row_missing' });
        continue;
      }
      const wantStock = norm(m.sku.stock);
      if (r.stock !== wantStock) {
        bad.push({ key: k, stock: [r.stock, wantStock] });
        continue;
      }
      okCount++;
    }
    if (okCount === matched.length) {
      return { ok: true, round, wrote: res.wrote, rows: matched.length, okCount, heads: t.heads, cols: t.cols };
    }
    if (round === rounds) {
      return { ok: false, why: 'verify_mismatch', round, rows: matched.length, okCount, bad: bad.slice(0, 5), heads: t.heads };
    }
  }
  return { ok: false, why: 'exhausted' };
}

/** 单维校验（把 result 转成 run_listing 需要的形式） */
export function toSingleSpecResult(r) {
  return {
    ok: !!(r && r.ok),
    writes: (r && r.wrote) || 0,
    covered: (r && r.rows) || 0,
    okRows: (r && r.okCount) || 0,
    why: (r && r.why) || null,
    heads: (r && r.heads) || [],
  };
}
