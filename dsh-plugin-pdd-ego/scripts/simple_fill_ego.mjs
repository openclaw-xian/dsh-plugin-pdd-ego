/**
 * 简单填值（实时探查 + 逐列映射，支持 0/1/2/N 维）
 *
 * 为什么不用 fillSkuRowsCDP：
 *   那套是为「几百行 + 滚动续填」设计的（二维分组键 + sticky 分组 + 断点），
 *   单行/少量行根本不需要，反而因为两维键对不上而填不进去。
 *
 * 这套逻辑：
 *   1. 读表头 → 实时找出「库存/拼单价/单买价/规格编码」在哪一列
 *   2. 读每一行的维度值（前 N 个非指标列）
 *   3. 用 product.skus 的维度值与页面行逐个映射（N 维通用，缺列忽略）
 *   4. 用原生 setter + input/change 事件填（拼多多的输入框吃这个）
 *   5. 读回校验
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SKIP_KW = ['库存', '拼单价', '单买价', '规格编码', '商品编码', '商家编码', '预览图', '状态'];

/** 读表：表头 + 每行的维度值与指标值（只读） */
export async function readSkuTable(page) {
  return page
    .evaluate(() => {
      const n = (s) => (s || '').replace(/\s+/g, ' ').trim();
      const vis = (e) => !!(e && e.offsetParent);
      const SKIP = ['库存', '拼单价', '单买价', '规格编码', '商品编码', '商家编码', '预览图', '状态'];

      // 找 SKU 表
      const tables = [...document.querySelectorAll('table')].filter((t) => vis(t) && t.querySelector('tbody tr'));
      let table = null;
      let headRow = null;
      for (const t of tables) {
        const rows = [...t.querySelectorAll('tr')].filter(vis);
        for (const r of rows) {
          const cells = [...r.children];
          const txts = cells.map((c) => n(c.innerText));
          if (txts.some((x) => x.includes('库存')) && txts.some((x) => x.includes('拼单价') || x.includes('单买价'))) {
            table = t;
            headRow = r;
            break;
          }
        }
        if (table) break;
      }
      if (!table || !headRow) return { ok: false, why: 'no_sku_table' };

      const heads = [...headRow.children].map((c) => n(c.innerText));
      const idx = (kw) => heads.findIndex((h) => h.includes(kw));
      const cols = {
        stock: idx('库存'),
        group: idx('拼单价'),
        single: idx('单买价'),
        code: idx('规格编码') >= 0 ? idx('规格编码') : idx('商品编码'),
      };
      const dimCols = heads
        .map((h, i) => ({ h, i }))
        .filter((x) => x.h && !SKIP.some((k) => x.h.includes(k)))
        .map((x) => x.i);

      const tbody = table.querySelector('tbody');
      const rows = [...tbody.querySelectorAll('tr')].filter(vis).map((tr, ri) => {
        const tds = [...tr.children];
        const read = (ci) => {
          if (ci == null || ci < 0 || !tds[ci]) return '';
          const inp = tds[ci].querySelector('input');
          return inp ? String(inp.value ?? '') : n(tds[ci].innerText);
        };
        return {
          ri,
          dims: dimCols.map((ci) => read(ci)),
          stock: read(cols.stock),
          group: read(cols.group),
          single: read(cols.single),
          code: read(cols.code),
        };
      });
      return { ok: true, heads, cols, dimCols, rows };
    })
    .catch((e) => ({ ok: false, why: 'eval_failed:' + String(e.message).slice(0, 60) }));
}

/** 按维度值把页面行与 sku 映射（N 维通用：逐列比对，页面多余的列忽略） */
function matchRows(pageRows, dimNames, skus) {
  const keyOfArr = (arr) => arr.map((x) => String(x ?? '').trim()).join('\u0001');
  const norm = (x) => String(x ?? '').trim();
  // sku → 期望的维度值数组（按 dimNames 顺序）
  const want = skus.map((s) => ({ sku: s, vals: dimNames.map((d) => norm(s[d])) }));
  const out = [];
  const used = new Set();
  for (const r of pageRows) {
    const rv = r.dims.map(norm);
    // 在 want 里找：维度值逐个匹配（页面列可能比 dimNames 多，取前 len(dimNames) 个非空匹配）
    let hitIdx = -1;
    for (let i = 0; i < want.length; i++) {
      if (used.has(i)) continue;
      const w = want[i].vals;
      // 页面维度值前 N 个 vs 期望值：允许页面值包含后缀（如「2*3米【xxx】」）
      const ok = w.every((wv, k) => {
        if (!wv) return true; // 该维没值 → 不校验这一列
        const pv = rv[k] ?? '';
        return pv === wv || pv.includes(wv) || wv.includes(pv);
      });
      if (ok) {
        hitIdx = i;
        break;
      }
    }
    if (hitIdx >= 0) {
      used.add(hitIdx);
      out.push({ row: r, sku: want[hitIdx].sku });
    }
  }
  return out;
}

/** 填值 + 读回（简单版：按行一次性 setter 批量填） */
export async function fillSkuSimple(page, P, { rounds = 2, log = () => {} } = {}) {
  const dimNames = P.dimensions || [];
  const skus = P.skus || [];

  for (let round = 1; round <= rounds; round++) {
    const t = await readSkuTable(page);
    if (!t.ok) return { ok: false, why: t.why, round };

    const pairs = matchRows(t.rows, dimNames, skus);
    if (!pairs.length) {
      return { ok: false, why: 'no_row_matched', round, heads: t.heads, pageRows: t.rows.length, dims: dimNames };
    }

    // 一次性填（按 row.ri + 列号）
    const payload = pairs.map((p) => ({
      ri: p.row.ri,
      stock: p.sku.stock,
      group: p.sku.group_price,
      single: p.sku.single_price,
      code: p.sku.code,
    }));
    const res = await page
      .evaluate(
        (ARGS) => {
          const items = (ARGS && ARGS.items) || [];
          const cols = (ARGS && ARGS.cols) || {};
          try {
          const proto = window.HTMLInputElement && window.HTMLInputElement.prototype;
          const desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
          const setter = desc && desc.set;
          const setv = (el, v) => {
            if (setter) {
              setter.call(el, String(v));
            } else {
              el.value = String(v);
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
          };
          const vis = (e) => !!(e && e.offsetParent);
          const n = (s) => (s || '').replace(/\s+/g, ' ').trim();
          let table = null;
          for (const t of [...document.querySelectorAll('table')].filter((x) => vis(x) && x.querySelector('tbody tr'))) {
            const txt = n(t.innerText);
            if (/库存/.test(txt) && /拼单价|单买价/.test(txt)) {
              table = t;
              break;
            }
          }
          if (!table) return { ok: false, why: 'no_table' };
          const tb = table.querySelector('tbody') || table;
          const trs = [...tb.querySelectorAll('tr')].filter(vis);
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
          } catch (e) {
            return { ok: false, why: 'inner:' + String((e && e.message) || e).slice(0, 120) };
          }
        },
        { items: payload, cols: t.cols },
      )
      .catch((e) => ({ ok: false, why: 'fill_eval_failed:' + String(e.message).slice(0, 60) }));

    if (!res || !res.ok) return { ok: false, why: (res && res.why) || 'fill_failed', round, wrote: (res && res.wrote) || 0 };
    await sleep(1000);

    // 读回
    const t2 = await readSkuTable(page);
    if (!t2.ok) return { ok: false, why: 'verify_read_failed', round };
    let okCount = 0;
    const bad = [];
    for (const p of pairs) {
      const still = t2.rows.find((r) => r.ri === p.row.ri) || t2.rows.find((r) => r.dims.join('|') === p.row.dims.join('|'));
      if (!still) {
        bad.push({ dims: p.row.dims, why: 'row_missing' });
        continue;
      }
      const wantStock = String(p.sku.stock ?? '').trim();
      const wantCode = String(p.sku.code ?? '').trim();
      if (still.stock === wantStock && (!wantCode || still.code === wantCode)) {
        okCount++;
      } else {
        bad.push({ dims: p.row.dims, stock: [still.stock, wantStock], code: [still.code, wantCode] });
      }
    }
    const total = skus.reduce((a, s) => a + (Number(s.stock) || 0), 0);
    const got = t2.rows.reduce((a, r) => a + (Number(String(r.stock).replace(/[^\d.]/g, '')) || 0), 0);

    if (okCount === pairs.length) {
      return {
        ok: true,
        round,
        wrote: res.wrote,
        covered: pairs.length,
        okCount,
        stockSum: got,
        expected: total,
        heads: t.heads,
        cols: t.cols,
        dimCols: t.dimCols,
      };
    }
    log(`[单规格] 第 ${round} 轮：ok ${okCount}/${pairs.length}，bad=${JSON.stringify(bad.slice(0, 3))}`);
    if (round === rounds) {
      return { ok: false, why: 'verify_mismatch', round, wrote: res.wrote, covered: pairs.length, okCount, bad: bad.slice(0, 5), heads: t.heads };
    }
  }
  return { ok: false, why: 'exhausted' };
}
