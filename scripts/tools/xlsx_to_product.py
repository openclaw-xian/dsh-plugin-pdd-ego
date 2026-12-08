#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
xlsx_to_product.py —— 素材包一键生成 product.json（read_excel + build_product 的胶水）

用法：
  python xlsx_to_product.py --assets "<素材包根目录>" \
                            --out    "<包目录>/work" \
                            [--attrs-from "<参考 product.json>"] \
                            [--title "..."] [--brand 祺讯] [--ref 128]

逻辑：
  1) 用 read_excel.py 解析 商品信息.xlsx → 结构化数据
  2) 组装 listing.json（rows 直通模式，逐行给 stock/价格/编码/预览图绝对路径）
  3) 调 build_product.py --listing --assets --out 生成 work/product.json
"""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
PY = sys.executable
READ_EXCEL = os.path.join(HERE, 'read_excel.py')
BUILD = os.path.join(HERE, 'build_product.py')


def run_json(script, args):
    p = subprocess.run([PY, '-X', 'utf8', script] + args, capture_output=True, text=True, encoding='utf-8')
    out = (p.stdout or '') + '\n' + (p.stderr or '')
    i = out.find('{')
    if i < 0:
        raise SystemExit('cannot parse json from %s\n%s' % (script, out[:500]))
    try:
        return json.loads(out[i:out.rfind('}') + 1])
    except Exception:
        raise SystemExit('bad json from %s\n%s' % (script, out[:500]))


def find_dir(root, *needles):
    """在 root 下按关键字找目录（支持 拼多多/<包名>/ 两层结构）"""
    for dirpath, dirnames, _ in os.walk(root):
        for d in dirnames:
            for n in needles:
                if n in d:
                    return os.path.join(dirpath, d)
    return None



def read_excel_attrs(xlsx_path):
    """从素材包 Excel 直接读类目属性（表头行 + 元数据行 + 产品行）。

    read_excel.py 只输出标题/品牌/价格/类目/图片/SKU，不含产品属性；
    这里按 Excel 的列元数据把属性列取出来（多值按 ,，、/;； 拆分）。
    """
    try:
        from openpyxl import load_workbook
    except Exception:
        return {}
    try:
        wb = load_workbook(xlsx_path, data_only=True)
    except Exception:
        return {}
    ws = wb['拼多多'] if '拼多多' in wb.sheetnames else wb[wb.sheetnames[0]]
    header_row = None
    for r in range(1, min(ws.max_row, 20) + 1):
        vals = [str(ws.cell(row=r, column=c).value or '') for c in range(1, ws.max_column + 1)]
        if any('商品标题' in v for v in vals):
            header_row = r
            break
    if header_row is None:
        return {}
    # ★ 行结构：R2=商品级表头 / R3=SKU级表头 / R4=元数据(隐藏) / R5=数据
    #   旧代码按 header_row+1/+2 取，实际把 R3(SKU表头) 当元数据、R4(JSON) 当数据 → 属性被填成 {"key":"title"...
    #   现在：元数据行 = 找第一个以 { 开头的内容行；数据行 = 元数据行 + 1
    meta_row = header_row + 2          # R4
    data_row = header_row + 3          # R5
    # 兜底：若 R4 不像元数据（不以 { 开头），再按原逻辑回退
    _m4 = ws.cell(row=meta_row, column=1).value
    _has_meta = False
    for _c in range(1, ws.max_column + 1):
        _v = ws.cell(row=meta_row, column=_c).value
        if isinstance(_v, str) and _v.strip().startswith('{'):
            _has_meta = True
            break
    if not _has_meta:
        meta_row, data_row = header_row + 1, header_row + 2
    SKIP_WORDS = ['预览图', '库存', '拼单价', '单买价', '规格编码', '商品规格', '轮播图',
                  '商品详情', '参考价', '商品标识', '编码']
    SPECIAL = {'composition': '成分含量', 'origin': '产地', 'shape': '形状'}
    attrs = {}
    for c in range(1, ws.max_column + 1):
        raw_h = str(ws.cell(row=header_row, column=c).value or '').strip()
        if not raw_h:
            continue
        h = raw_h.replace('★', '').replace('*', '').strip()   # B8 的必填标记 * 要去掉
        if any(w in h for w in SKIP_WORDS):
            continue
        meta = {}
        m = ws.cell(row=meta_row, column=c).value
        if isinstance(m, str) and m.strip().startswith('{'):
            try:
                meta = json.loads(m)
            except Exception:
                meta = {}
        key = str(meta.get('key') or '')
        if key.startswith('__'):
            continue                      # 商品标识 / __skuSpecType*
        if meta.get('parentKey'):
            continue                      # SKU 维度列
        if key in ('mainImages', 'title', 'brand'):
            continue
        name = SPECIAL.get(key, h)
        v = ws.cell(row=data_row, column=c).value
        if v is None or not str(v).strip():
            continue                      # 空值不写（交给必填探测暴露）
        # ★ 保护「600g/㎡」这类单位，避免被当多值分隔符拆开
        _raw = str(v).strip()
        for _u in ('kg/㎡', 'KG/㎡', 'g/㎡', 'G/㎡', 'mg/㎡', 'ml/㎡', 'mL/㎡'):
            _raw = _raw.replace(_u, _u.replace('/', '@@SLASH@@'))
        parts = [p.strip().replace('@@SLASH@@', '/') for p in re.split(r'[,，、/;；]', _raw) if p.strip()]
        if parts:
            attrs[name] = parts
    return attrs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--assets', required=True, help='素材包根目录（含 商品信息.xlsx）')
    ap.add_argument('--out', required=True, help='输出目录（work）')
    ap.add_argument('--attrs-from', default='', help='从参考 product.json 继承 attributes')
    ap.add_argument('--title', default='')
    ap.add_argument('--brand', default='')
    ap.add_argument('--ref', type=float, default=0)
    ap.add_argument('--dry', action='store_true', help='只生成 listing.json 不 build')
    a = ap.parse_args()

    xlsx = None
    for dirpath, _, files in os.walk(a.assets):
        for f in files:
            if f.endswith('.xlsx') and not f.startswith('~$') and '商品信息' in f:
                xlsx = os.path.join(dirpath, f)
                break
        if xlsx:
            break
    if not xlsx:
        raise SystemExit('找不到 商品信息.xlsx in %s' % a.assets)

    d = run_json(READ_EXCEL, [xlsx])
    if not d.get('ok'):
        raise SystemExit('read_excel failed: %s' % json.dumps(d.get('warnings'), ensure_ascii=False))

    prod = d.get('product') or {}
    dims = d.get('dimensions') or []
    skus = d.get('skus') or []
    v0 = []
    v1 = []
    for s in skus:
        # ★ 支持 1 个维度（只填一个规格区）甚至 0 个：不能直接取 dims[1] if len(dims) > 1 else ''
        k0 = str(s.get(dims[0], '')) if len(dims) > 0 else ''
        k1 = str(s.get(dims[1] if len(dims) > 1 else '', '')) if len(dims) > 1 else ''
        if k0 not in v0:
            v0.append(k0)
        # ★ 只有真的存在第 2 个维度时才收集 k1（否则 v1 会多出一组，预检报「维度数与取值组数不一致」）
        if len(dims) > 1 and k1 and k1 not in v1:
            v1.append(k1)

    sku_dir = find_dir(a.assets, '预览图', 'SKU图') or a.assets
    detail_dir = find_dir(a.assets, '商品详情', '详情图') or a.assets
    main_dir = find_dir(a.assets, '商品轮播图', '主图') or a.assets

    rows = []
    for s in skus:
        pv = str(s.get('preview') or '')
        pv_path = os.path.join(sku_dir, pv) if pv and not os.path.isabs(pv) else pv
        # ★ 自带区字段（如 颜色分类/厚度）也带上：上架 ⑤d 要用
        _RESERVED = {'preview', 'stock', 'group_price', 'single_price', 'code', 'goods_code'}
        # ★ 所有非 SKU 字段都带上（含 dimensions 字段本身）：
        #   rows 直通模式下 build_product 优先用这些直接值，避免 3 维时 i0/i1 不够用
        _extra = {
            k: v for k, v in s.items()
            if k not in _RESERVED and v not in (None, '')
        }
        # ★ v1.1.84：安全取下标（自带区包的第二维度值可能为空 → index('') 会抛 ValueError）
        def _idx(lst, val):
            v = str(val if val is not None else '').strip()
            if not v:
                return 0
            try:
                return lst.index(v)
            except ValueError:
                return 0

        rows.append({
            **_extra,
            'i0': _idx(v0, s.get(dims[0], '')),
            'i1': _idx(v1, s.get(dims[1], '')) if len(dims) > 1 else 0,
            'stock': s.get('stock') or 9999,
            'group_price': s.get('group_price'),
            'single_price': s.get('single_price'),
            'code': s.get('code'),
            'preview': pv_path.replace('\\', '/'),
        })

    # 默认直接按 Excel 的产品属性列取（不依赖参考包）；--attrs-from 只用于覆盖同名项
    attrs = d.get('attributes') or read_excel_attrs(xlsx)
    if a.attrs_from and os.path.isfile(a.attrs_from):
        ref = json.load(open(a.attrs_from, encoding='utf-8-sig'))
        ref_attrs = (ref.get('product') or {}).get('attributes') or {}
        if ref_attrs:
            attrs = {**attrs, **ref_attrs}

    listing = {
        'category': prod.get('category') or d.get('category'),
        'category_id': prod.get('category_id') or d.get('category_id') or '',
        'title': a.title or prod.get('title'),
        'brand': a.brand or prod.get('brand') or '祺讯',
        'ref_price': a.ref or prod.get('ref_price') or 128,
        'dimensions': dims,
        'attrs': attrs,
        'v0': v0,
        'v1': v1,
        'stock': 9999,
        'dirs': {'main': main_dir, 'detail': detail_dir, 'sku': sku_dir},
        'rows': rows,
        # ★★ P0-4/P0-5：把数据层的告警一直带到 product.json，否则「属性/单值列被丢弃」永远不可见
        'warnings': d.get('warnings') or [],
        'blocking_warnings': d.get('blocking_warnings') or [],
        'single_value_dropped': d.get('single_value_dropped') or [],
    }

    os.makedirs(a.out, exist_ok=True)
    lp = os.path.join(a.out, 'listing.json')
    json.dump(listing, open(lp, 'w', encoding='utf-8', newline='\n'), ensure_ascii=False, indent=1)
    print('[listing] %s  (skus=%d, dims=%s, v0=%d, v1=%d)' % (lp, len(rows), dims, len(v0), len(v1)))

    if a.dry:
        return

    r = subprocess.run([PY, '-X', 'utf8', BUILD, '--listing', lp, '--assets', a.assets, '--out', a.out],
                       capture_output=True, text=True, encoding='utf-8')
    out = (r.stdout or '') + (r.stderr or '')
    print(out.strip()[-1200:])
    if r.returncode != 0:
        raise SystemExit('build_product failed rc=%d' % r.returncode)


if __name__ == '__main__':
    main()
