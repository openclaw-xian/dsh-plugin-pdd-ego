#!/usr/bin/env python3
"""PDD asset package Excel reader with strict precheck.

ok is true only when data is complete enough to list:
- sku_count > 0
- required fields present and non-empty
- ref_price > max(single_price)
- no blocking warnings
"""
import json
import os
import re
import sys
from pathlib import Path

try:
    from openpyxl import load_workbook
except ModuleNotFoundError:
    # PATH 上的 python 可能是没装 openpyxl 的虚拟环境；直接抛裸栈会让人误以为素材包坏了。
    # 这里给能照做的提示（不写死任何本机路径），仍按硬错误 exit 1。
    sys.stderr.write(
        "★ 当前解释器没有 openpyxl：%s\n"
        "  不要用这个 python 跑本脚本。处理方式任选其一：\n"
        "    1) 换一个装了 openpyxl 的解释器（<该解释器> -m pip install openpyxl 也行）\n"
        "    2) 设环境变量 PDD_PYTHON=<带 openpyxl 的 python.exe>\n"
        "    3) 在 DSH 插件配置里写 pythonPath（插件会把它注入 PDD_PYTHON）\n"
        % sys.executable
    )
    raise SystemExit(1)

DIM_CANDIDATES = [
    "颜色", "款式", "尺寸", "规格", "颜色分类", "规格类型",
    "商品规格", "自定义规格名", "图案", "花色", "系列",
    # ★ B4：厚/宽/长/克重也是常见规格维度
    "厚度", "宽度", "长度", "克重", "重量",
]
SKU_METRIC_KEYS = {
    "预览图文件名", "库存", "拼单价", "单买价", "规格编码",
    "商品编码", "商家编码", "价格", "数量", "skuPreviewImage",
    "skuStock", "skuGroupPrice", "skuSinglePrice", "skuCode",
    "goodsCode", "规格图片",
}
# 产品级属性列提取时跳过的列（图片/标题/价格/品牌/规格指标等）
ATTR_SKIP_COLUMNS = {
    "商品标识", "商品轮播图", "商品标题", "商品参考价", "商品详情", "商品规格",
    "品牌", "规格编码", "商品编码", "商家编码", "自定义规格名",
} | SKU_METRIC_KEYS
BLOCKING_PREFIXES = (
    "no_pdd_sheet", "no_path", "file_not_found", "sku_count_zero",
    "no_title", "missing_title", "missing_ref_price",
    "ref_price_not_greater", "no_skus", "parse_error",
)



def _re_num(text):
    """★ L7：从「10片/盒」「2盒」「10g」里取数字；取不到就返回 None。"""
    import re as _re
    m = _re.search(r"(\d+(?:\.\d+)?)", str(text or ""))
    if not m:
        return None
    v = m.group(1)
    return v[:-2] if v.endswith(".0") else v

def _load_tool_config() -> dict:
    """读取同目录 config.json；缺失、带 BOM 或损坏时退回空配置。"""
    try:
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json"), encoding="utf-8-sig") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


TOOL_CONFIG = _load_tool_config()
# 以素材包 Excel 为准：允许同编码（商家编码常按颜色+尺寸填，与商品维度不一致）。
ALLOW_DUPLICATE_CODES = bool(TOOL_CONFIG.get("allow_duplicate_codes", False))

# 属性值若是「纯数字 + 单位」，只留数字：发品页的厚度等字段是数字输入框，写 `2mm` 会报
# 「厚度必须是数字」。带附加文字的值（如 `2.00mm（含）-2.50mm（不含）`）保持原样。
NUMERIC_UNIT = re.compile(r"^\s*(-?\d+(?:\.\d+)?)\s*(?:mm|毫米|cm|厘米|m|米|kg|千克|g|克)\s*$", re.IGNORECASE)


def _numeric_unit_strip(value: str) -> str:
    m = NUMERIC_UNIT.match(value)
    return m.group(1) if m else value


def _is_blocking(w: str) -> bool:
    if w.startswith(BLOCKING_PREFIXES):
        return True
    if w.startswith("sku_") and (
        "empty_stock" in w
        or "empty_group_price" in w
        or "empty_code" in w
        or "empty_single_price" in w
        or "empty_preview" in w
    ):
        return True
    if w in ("no_title_column", "no_stock_column", "no_group_price_column",
             "no_single_price_column", "no_ref_price_column", "no_preview_column",
             "missing_title", "missing_ref_price"):
        return True
    # 图片路径不参与 ok 判定（2026-09-29 依据审计修正）：图片常放在 Excel 兄弟目录，
    # read_excel 的资产根扫不到是常态；playbook 也写明「图不在 asset_roots 可忽略 blocking，靠 opts 传绝对路径」。
    # 照原判据会让标准素材包必然 ok=false，而门禁又要求 ok!==true 就停工 —— 流程永远开不了工。
    if w.startswith("duplicate_codes:"):
        return not ALLOW_DUPLICATE_CODES
    if w.startswith("ref_price_not_greater"):
        return True
    return False


def _norm_header(v) -> str:
    """Normalize header cell: strip ★/☆/*, quotes, whitespace."""
    if v is None:
        return ""
    s = str(v).strip()
    for ch in ("★", "☆", "*", "＊", "※"):
        s = s.replace(ch, "")
    return s.strip()


def _find_image(roots, filename: str):
    name = filename.strip()
    if not name:
        return True
    for root in roots:
        if not root or not Path(root).exists():
            continue
        try:
            if any(Path(root).rglob(name)):
                return True
        except OSError:
            continue
    return False


def _asset_roots(path: Path, ws_settings_root=None):
    roots = []
    if ws_settings_root:
        roots.append(Path(ws_settings_root))
    roots.append(path.parent)
    # de-dup while preserving order
    seen = set()
    out = []
    for r in roots:
        rp = str(Path(r).resolve()) if Path(r).exists() else str(r)
        if rp not in seen:
            seen.add(rp)
            out.append(Path(r))
    return out


def _read_settings_root(wb, package_dir: Path):
    """Optional 素材包设置 sheet with 根目录 / asset root."""
    for name in wb.sheetnames:
        if "素材包" in name or "设置" in name:
            ws = wb[name]
            for row in ws.iter_rows(min_row=1, max_row=min(30, ws.max_row), values_only=True):
                for i, v in enumerate(row):
                    if v is None:
                        continue
                    s = _norm_header(v)
                    if s in ("根目录", "素材根目录", "素材包根目录", "asset_root", "图片根目录") and i + 1 < len(row):
                        nxt = row[i + 1]
                        if nxt:
                            return str(nxt).strip()
                    if "=" in s and s.split("=", 1)[0].strip() in ("根目录", "素材根目录", "素材包根目录"):
                        return s.split("=", 1)[1].strip()
    # Prefer real package dir when configured path is stale/missing
    if package_dir and Path(package_dir).exists():
        return str(package_dir)
    return None


def _header_map(ws, row_idx):
    """Map normalized header name -> column index (0-based). Later cols don't overwrite first."""
    hdr = {}
    for r in ws.iter_rows(min_row=row_idx, max_row=row_idx, values_only=True):
        for i, v in enumerate(r):
            k = _norm_header(v)
            if k and k not in hdr:
                hdr[k] = i
    return hdr


def _list_images(folder_names, roots, exts=(".png", ".jpg", ".jpeg", ".webp")):
    """Collect image filenames under matching folder names (sorted)."""
    found = []
    for root in roots:
        rootp = Path(root)
        if not rootp.exists():
            continue
        for dirpath, dirnames, filenames in os.walk(rootp):
            base = Path(dirpath).name
            if base not in folder_names:
                continue
            for fn in sorted(filenames):
                if Path(fn).suffix.lower() in exts:
                    found.append(fn)
    # stable unique
    seen = set()
    out = []
    for f in found:
        if f not in seen:
            seen.add(f)
            out.append(f)
    return out


def parse(path):
    path = Path(path)
    wb = load_workbook(path, data_only=True)
    sheets = wb.sheetnames
    pdd = next((s for s in sheets if "拼多多" in s or "pdd" in s.lower()), sheets[0] if sheets else None)
    if not pdd:
        return {"error": "no_pdd_sheet", "sheets": sheets, "ok": False, "warnings": ["no_pdd_sheet"]}
    ws = wb[pdd]

    # Row 2 product headers; row 3 SKU subheaders (also merge dims found on row 2)
    hdr = _header_map(ws, 2)
    sku_hdr = _header_map(ws, 3)

    # Also allow alternate header row if row 2 looks like metadata only
    if not hdr:
        hdr = _header_map(ws, 1)

    # ★ 读 R4 的元数据 key（列索引 0-based → key 字符串）
    #   用途：精确区分「真维度」(__skuSpecTypeN) / 「自带区」(key 是属性名) / 「SKU 字段」
    meta_key = {}
    # ★★ 出包报告2 2026-12-09（P0-2）：**复合属性的子字段**
    #   R4 元数据：{"key":"尺寸","sub":"长","required":true}
    #   → 合成 attributes["尺寸"] = {"长": 80, "宽": 10, "厚": 2}
    meta_sub = {}
    try:
        for _c in range(1, (ws.max_column or 0) + 1):
            _v = ws.cell(row=4, column=_c).value
            if _v and isinstance(_v, str):
                _m = re.search(r'"key"\s*:\s*"([^"]+)"', _v)
                if _m:
                    meta_key[_c - 1] = _m.group(1)   # 0-based，与 _header_map 对齐
                    _sm = re.search(r'"sub"\s*:\s*"([^"]*)"', _v)
                    if _sm and _sm.group(1):
                        meta_sub[_c - 1] = _sm.group(1)
    except Exception:
        meta_key = {}
        meta_sub = {}

    # ★ P0-5：被判为「单值」而不进矩阵的列（不能静默丢弃）
    _dropped_single = []

    # Dimension detection: prefer row 3, also accept known dims on row 2
    dim_names = []
    for name in DIM_CANDIDATES:
        if name in sku_hdr:
            dim_names.append(name)
    if not dim_names:
        for name in DIM_CANDIDATES:
            if name in hdr and name not in SKU_METRIC_KEYS:
                dim_names.append(name)
    if not dim_names:
        dim_names = [
            k for k in list(sku_hdr.keys()) + list(hdr.keys())
            if k not in SKU_METRIC_KEYS and k not in dim_names
        ]
        # stable unique
        _seen = set()
        _dims = []
        for k in dim_names:
            if k not in _seen:
                _seen.add(k)
                _dims.append(k)
        dim_names = _dims

    # 维度顺序一律跟 Excel 列序走（不按候选词表的顺序）：页面的规格类型下拉文案
    # 常带后缀（如「尺寸常用」「款式常用」），只按列序填充才能两维都落在正确位置。
    def _dim_column(name):
        if name in sku_hdr and isinstance(sku_hdr[name], int):
            return sku_hdr[name]
        if name in hdr and isinstance(hdr[name], int):
            return hdr[name]
        return 10 ** 6

    # ★ 用 R4 key 校正维度：
    #   - 有 __skuSpecTypeN 的列 → 真维度（以它为准）
    #   - 只有自带区 key（如 {"key":"厚度"}）的列 → 不算维度
    if meta_key:
        # ★ dimensions 必须是「**全矩阵维度**」= 真维度(__skuSpecTypeN) + 自带区列(颜色分类/厚度)
        #   只用真维度会导致多色 SKU 丢行（实测：2色×2尺 → 表格 4 行但只填 2 行）
        #   自带区是否建规格类型由 run_listing 侧的 coveredByBuiltin 判断（不是靠 dimensions 少列）
        _FIXED1 = {"__productId", "mainImages", "title", "brand", "referencePrice",
                   "detailImages", "skuPreviewImage", "skuStock", "skuGroupPrice",
                   "skuSinglePrice", "skuCode", "goodsCode"}
        # 规格区列 = R3 表头里出现的列（颜色分类/厚度/尺寸）
        #   属性列只在 R2 有表头、不在 R3 → 不会被误算
        _r3_names = set(sku_hdr.keys())
        _spec_ci = sorted([
            ci for ci, k in meta_key.items()
            if str(k).startswith('__skuSpecType') or (str(k) in _r3_names and str(k) not in _FIXED1)
        ])
        if _spec_ci:
            _names = []
            for ci in _spec_ci:
                # 表头名：R3 优先，其次 R2
                nm = None
                for k, v in sku_hdr.items():
                    if v == ci:
                        nm = k
                        break
                if not nm:
                    for k, v in hdr.items():
                        if v == ci:
                            nm = k
                            break
                if nm:
                    _names.append(nm)
            if _names:
                # ★ 单值列不进矩阵维度：厚度这种「所有 SKU 都是 4」的列只是自带区填充，
                #   算进 dimensions 会让表格多一维、填值行数错乱（实测 2色×2尺 只填 2 行）
                #   真维度(__skuSpecTypeN) 永远保留；自带区列只有 ≥2 个不同值才算矩阵维度
                _spec_cols = {ci: k for ci, k in meta_key.items()}
                _kept = []
                for _nm in _names:
                    _ci = None
                    for _k3, _v3 in {**sku_hdr, **hdr}.items():
                        if _k3 == _nm and isinstance(_v3, int):
                            _ci = _v3
                            break
                    _key = str(meta_key.get(_ci, "")) if _ci is not None else ""
                    # ★★ 出包报告2 2026-12-09（P0-2）：**composite 展开列不是维度**
                    #   `尺寸-长/宽/厚` 会被 canon() 当成含「尺寸」的维度候选，
                    #   但它实际是**属性的子字段**（R4 带 sub）→ 跳过，
                    #   否则会报 single_value_column_not_used:尺寸-长 并把它们丢掉
                    if _ci is not None and meta_sub.get(_ci):
                        continue
                    if _key.startswith("__skuSpecType"):
                        _kept.append(_nm)          # 真维度：一定保留
                        continue
                    # 自带区：统计数据行唯一值
                    _vals = set()
                    for _r in range(5, min(ws.max_row + 1, 200)):
                        _v = ws.cell(row=_r, column=(_ci + 1)).value if _ci is not None else None
                        if _v is not None and str(_v).strip():
                            _vals.add(str(_v).strip())
                    if len(_vals) >= 2:
                        _kept.append(_nm)          # 多值：参与矩阵
                    elif _nm in _r3_names:
                        # ★★ P0-5（问题报告 2026-12-08）：**R3 规格区表头里的列 = 页面的规格类型**，
                        #   即使只有 1 个值也必须保留 —— 否则这个维度整个丢失（典型：「款式」只有 1 个值）
                        #   这与「厚度/净含量」不同：它们在 R2 属性列（页面是自带区），不会进这个分支
                        _kept.append(_nm)
                    else:
                        # 单值且不在 R3 → 确实不应该占一个矩阵维度；但不能静默丢弃
                        _dropped_single.append(_nm)
                if _kept:
                    dim_names = _kept

    dim_names = sorted(dim_names, key=_dim_column)

    def col(*names):
        for n in names:
            if n in hdr:
                return hdr[n]
            if n in sku_hdr:
                return sku_hdr[n]
        return None

    c_title = col("商品标题", "标题", "宝贝标题", "title", "★ 商品标题")
    c_brand = col("品牌", "brand")
    c_ref = col("商品参考价", "参考价", "referencePrice")
    c_detail = col("商品详情", "详情", "detailImages")
    c_main = col("商品轮播图", "主图", "mainImages", "1:1主图")
    c_stock = col("库存", "数量", "skuStock")
    c_group = col("拼单价", "skuGroupPrice")
    c_single = col("单买价", "skuSinglePrice")
    c_code = col("规格编码", "skuCode")
    c_goods = col("商品编码", "goodsCode", "商家编码")
    c_prev = col("预览图文件名", "skuPreviewImage", "规格图片")
    c_name = col("商品名称", "商品标识", "title")

    # Category from sheet title row: "拼多多 | platform=pdd | 家居生活 > ... | cateId=16435"
    r1 = str(ws.cell(1, 1).value or "")
    category = None
    cate_id = None
    if "|" in r1:
        parts = [p.strip() for p in r1.split("|")]
        for p in parts:
            if ">" in p:
                category = p
                break
        if not category and len(parts) >= 3:
            candidate = parts[2]
            if "platform" not in candidate and "=" not in candidate:
                category = candidate
    m = re.search(r"cateId=(\d+)", r1)
    if m:
        cate_id = m.group(1)

    data_start = None
    for r in range(5, min(ws.max_row + 1, 30)):
        vals = [ws.cell(r, c).value for c in range(1, min(ws.max_column + 1, 30))]
        if any(v is not None and str(v).strip() for v in vals):
            data_start = r
            break
    if not data_start:
        data_start = 5

    # 产品级属性列：数据行里重复出现、且不是 SKU 指标/维度/品牌/图片的那些列
    attr_cols = {}
    attr_values = {}
    # 固定列的 key（来自 make_pack 的 KEY 表）
    _FIXED_KEYS = {
        '__productId', 'mainImages', 'title', 'brand', 'referencePrice', 'detailImages',
        'skuPreviewImage', 'skuStock', 'skuGroupPrice', 'skuSinglePrice', 'skuCode', 'goodsCode',
    }
    # ★★ P0-4（问题报告 2026-12-08）：**不再因为「R4 有 key」就当自带区剔除属性**
    #   原因：make_pack 给**属性列**也写了 {"key":"材质"} 这种元数据，
    #   而自带区列的 key 也是同样格式（都是属性名本身）→ **无法从 R4 区分**
    #   实测：墙贴类目 12 个属性（材质/特点/风格/图案元素/墙贴样式/厚度/产地/工艺/
    #         适用空间/底胶种类/中层厚度/款式）全被当自带区剔除 → 属性填写率 7%，
    #         但 validateForm 仍 allPass（只校验 P.attributes 里有的键）
    #   修法：全部保留为属性；上架时 applyAttributesByCandidates 会自动跳过「页面没这一行」的键
    #         （它已经有 if (!pos) break 的行为）→ 真正的自带区由 ⑤d 处理，不会冲突
    _builtin_cands = set()
    for ci, k in (meta_key or {}).items():
        if str(k).startswith('__skuSpecType'):
            continue
        if str(k) in _FIXED_KEYS:
            continue
        _builtin_cands.add(ci)

    for name, ci in {**hdr, **sku_hdr}.items():
        if not name or name in ATTR_SKIP_COLUMNS or name in dim_names:
            continue
        if isinstance(ci, int):
            attr_cols[name] = ci          # 全部保留（不再剔除）

    rows = []
    for r in range(data_start, ws.max_row + 1):
        vals = [ws.cell(r, c).value for c in range(1, ws.max_column + 1)]
        if not any(v is not None and str(v).strip() for v in vals):
            continue
        row = {}
        title = vals[c_title] if c_title is not None and c_title < len(vals) else None
        name = vals[c_name] if c_name is not None and c_name < len(vals) else None
        if title or name:
            main_imgs = (
                [x.strip() for x in str(vals[c_main]).split(",") if x.strip()]
                if c_main is not None and c_main < len(vals) and vals[c_main]
                else []
            )
            detail_imgs = (
                [x.strip() for x in str(vals[c_detail]).split(",") if x.strip()]
                if c_detail is not None and c_detail < len(vals) and vals[c_detail]
                else []
            )
            row["_product"] = {
                "name": name or title,
                "title": title,
                "brand": vals[c_brand] if c_brand is not None and c_brand < len(vals) else None,
                "ref_price": vals[c_ref] if c_ref is not None and c_ref < len(vals) else None,
                "category": category,
                "category_id": cate_id,
                "main_images": main_imgs,
                "detail_images": detail_imgs,
            }
        dims = {}
        for dn in dim_names:
            ci = sku_hdr.get(dn, hdr.get(dn))
            if ci is not None and ci < len(vals) and vals[ci] is not None:
                dims[dn] = str(vals[ci]).strip()
        # ★ 自带区列的值也放进 sku（如 颜色分类/厚度）：
        #   它们不是 dimensions（不参与建规格表），但上架时 ⑤d 要拿它们填类目自带区块
        # ★ 自带区列（R4 key 既不是 __skuSpecType 也不是固定列）的值放进 sku，
        #   供上架时 ⑤d 填类目自带区块（如 颜色分类/厚度）
        _FIXED = {"__productId", "mainImages", "title", "brand", "referencePrice",
                  "detailImages", "skuPreviewImage", "skuStock", "skuGroupPrice",
                  "skuSinglePrice", "skuCode", "goodsCode"}
        _builtin_vals = {}
        for _ci, _k in (meta_key or {}).items():
            _ks = str(_k)
            if _ks.startswith("__skuSpecType") or _ks in _FIXED:
                continue
            if not (isinstance(_ci, int) and 0 <= _ci < len(vals)) or vals[_ci] is None:
                continue
            _nm = None
            for _k2, _v2 in {**sku_hdr, **hdr}.items():
                if _v2 == _ci:
                    _nm = _k2
                    break
            if _nm and str(vals[_ci]).strip():
                _raw = str(vals[_ci]).strip()
                # ★ L7（上架层报告 2026-12-05）：自带区的数值框**只收数字**
                #   用户不可能知道要填「10」而不是「10片/盒」→ 这里自动抽数字
                # ★★ v1.1.84：**只对数值型自带区**抽数字！
                #   不能对所有自带区都抽：「4-丁基间苯二酚」→4、
                #   「国妆网备字2026001234」→2026001234 都会被抽坏
                # ★★ P0-2（问题报告 2026-12-08）：两个修正
                #   1) **精确匹配**字段名，不是子串：「中层厚度」不能匹配「厚度」
                #   2) 值是「区间/枚举」时**不抽数字**：
                #      2.00mm（含）-2.50mm（不含） → 原样保留（抽成 2.00 会落空，页面下拉没这个选项）
                _NUMERIC_ZONES_EXACT = {'净含量', '包装规格', '厚度', '尺码', '克重', '重量', '尺寸', '规格', '数量'}
                _nm_s = str(_nm).strip()
                _is_enum = bool(re.search(r'[（(][含不]*[）)]|以下|以上|区间|[~至]|\d\s*(?:mm|cm|m|g|kg|ml|l)\s*-', _raw))
                _num = None
                if _nm_s in _NUMERIC_ZONES_EXACT and not _is_enum:
                    _num = _re_num(_raw)
                _builtin_vals[_nm] = _num if _num is not None else _raw


        if any(dims.values()) or _builtin_vals:
            row["sku"] = {
                **_builtin_vals,
                **dims,
                "preview": vals[c_prev] if c_prev is not None and c_prev < len(vals) else None,
                "stock": vals[c_stock] if c_stock is not None and c_stock < len(vals) else None,
                "group_price": vals[c_group] if c_group is not None and c_group < len(vals) else None,
                "single_price": vals[c_single] if c_single is not None and c_single < len(vals) else None,
                "code": vals[c_code] if c_code is not None and c_code < len(vals) else None,
                "goods_code": vals[c_goods] if c_goods is not None and c_goods < len(vals) else None,
            }
        for name, ci in attr_cols.items():
            if name in attr_values:
                continue
            if 0 <= ci < len(vals) and vals[ci] is not None:
                raw = str(vals[ci]).strip()
                if raw:
                    attr_values[name] = raw
        rows.append(row)

    attributes = {}
    _composite_attrs = {}   # ★ 父属性名 -> {sub: value}
    for name, raw in attr_values.items():
        # ★ 保护 "g/㎡" 这类带斜杠的单位：否则「600g/㎡（含）-1200g/㎡（不含）」会被按 / 拆成 3 段
        _raw2 = raw
        for _u in ("kg/㎡", "KG/㎡", "g/㎡", "G/㎡", "mg/㎡", "ml/㎡", "mL/㎡"):
            _raw2 = _raw2.replace(_u, _u.replace("/", "@@SLASH@@"))
        parts = [p.strip().replace("@@SLASH@@", "/") for p in re.split(r"[，,、;；/]", _raw2) if p.strip()]
        parts = [_numeric_unit_strip(p) for p in parts]
        if not parts:
            continue

        # ★★ 复合属性：该列的 R4 带 sub → 归到父属性下
        _ci = attr_cols.get(name)
        _sub = meta_sub.get(_ci) if isinstance(_ci, int) else None
        _pkey = meta_key.get(_ci) if isinstance(_ci, int) else None
        if _sub and _pkey:
            _composite_attrs.setdefault(_pkey, {})[_sub] = parts[0] if len(parts) == 1 else parts
        else:
            attributes[name] = parts

    # 合并复合属性（dict 形式）
    for _pk, _pv in _composite_attrs.items():
        attributes[_pk] = _pv

    product = None
    skus = []
    for row in rows:
        if "_product" in row:
            product = row["_product"]
        if "sku" in row:
            skus.append(row["sku"])

    if product is not None and attributes:
        product["attributes"] = attributes

    warnings = []
    # ★ P0-5：单值列被丢弃 → 明确告警（不再静默）
    for _dn in _dropped_single:
        warnings.append("single_value_column_not_used:" + str(_dn))
    if c_title is None:
        warnings.append("no_title_column")
    if c_stock is None:
        warnings.append("no_stock_column")
    if c_group is None:
        warnings.append("no_group_price_column")
    if c_single is None:
        warnings.append("no_single_price_column")
    if c_code is None:
        warnings.append("no_code_column")
    if c_ref is None:
        warnings.append("no_ref_price_column")
    if c_prev is None:
        warnings.append("no_preview_column")

    if not skus:
        warnings.append("sku_count_zero")

    for i, sku in enumerate(skus):
        if sku.get("stock") is None or str(sku.get("stock")).strip() == "":
            warnings.append(f"sku_{i}_empty_stock")
        if sku.get("group_price") is None or str(sku.get("group_price")).strip() == "":
            warnings.append(f"sku_{i}_empty_group_price")
        if sku.get("single_price") is None or str(sku.get("single_price")).strip() == "":
            warnings.append(f"sku_{i}_empty_single_price")
        if sku.get("code") is None or str(sku.get("code")).strip() == "":
            warnings.append(f"sku_{i}_empty_code")
        if sku.get("preview") is None or str(sku.get("preview")).strip() == "":
            warnings.append(f"sku_{i}_empty_preview")

    if not product or not product.get("title"):
        warnings.append("missing_title")
        product = product or {"name": None, "title": None}

    # 拼多多标题上限是「30 个汉字」，不是「60 个字符」（2026-09-30 对齐门禁口径）。
    # 此前用 len() > 60 判定，导致 30 汉字的标题（len=30）永远报不出来。
    # 这里按汉字数判定并保持**非阻塞**（超长由填表阶段去冗余，不在预检硬拦）。
    _title = str(product.get("title") or "") if product else ""
    if _title:
        _han = sum(1 for ch in _title if "\u4e00" <= ch <= "\u9fff")
        if _han > 30:
            warnings.append(f"title_han_over_30:{_han}")
        elif len(_title) > 60:
            warnings.append(f"title_too_long:{len(_title)}")

    max_single = None
    for sku in skus:
        try:
            p = float(sku.get("single_price") or 0)
            if max_single is None or p > max_single:
                max_single = p
        except (TypeError, ValueError):
            pass

    ref = product.get("ref_price") if product else None
    if ref is None or str(ref).strip() == "":
        warnings.append("missing_ref_price")
    elif max_single is not None:
        try:
            if float(ref) <= max_single:
                warnings.append(f"ref_price_not_greater_than_max_single:{ref}<={max_single}")
        except (TypeError, ValueError):
            warnings.append(f"ref_price_invalid:{ref}")

    settings_root = _read_settings_root(wb, path.parent)
    roots = _asset_roots(path, settings_root if settings_root and Path(settings_root).exists() else None)

    # Excel may leave image columns empty; discover from package folders
    if product is not None:
        if not product.get("main_images"):
            product["main_images"] = _list_images(
                {"商品轮播图", "主图", "1比1主图", "轮播图"}, roots
            )
        if not product.get("detail_images"):
            product["detail_images"] = _list_images(
                {"商品详情", "详情图", "宝贝详情", "详情"}, roots
            )
        # brand empty → 无品牌 (common PDD default)
        if not product.get("brand") or str(product.get("brand")).strip() in ("", "None"):
            product["brand"] = "无品牌/无注册商标"   # ★ B19：平台落地文案就是这个（不是「无品牌」）

        for img in (product.get("main_images") or []):
            img = img.strip()
            if img and not _find_image(roots, img):
                warnings.append(f"main_image_missing:{img}")
        for sku in skus:
            prev = sku.get("preview")
            if prev:
                prev = str(prev).strip()
                if prev and not _find_image(roots, prev):
                    warnings.append(f"preview_missing:{prev}")
        if not product.get("main_images"):
            warnings.append("no_main_images")
        if not product.get("detail_images"):
            warnings.append("no_detail_images")

    # Duplicate codes block listing
    codes = [str(s.get("code")).strip() for s in skus if s.get("code") not in (None, "")]
    dup = {c for c in codes if codes.count(c) > 1}
    if dup:
        warnings.append(f"duplicate_codes:{','.join(sorted(dup))}")

    # ★★ P2-13（问题报告 2026-12-08）：**预览图文件名里的颜色词 ↔ SKU 颜色词** 一致性检查
    #   实测：9 个包全部命中 —— 4 张预览图的文件名颜色标签与图片内容整体错位（同一批生成），
    #   而 xlsx_to_product 只按「颜色文本 → preview 文件名」直接对应 → 4 个 SKU 的预览图全配错，
    #   而 sku_previews 只数张数（4/4）照样 pass。
    #   这里只能检查「文件名 vs SKU 颜色」（无法看图片内容），但能捕到文件名与数据不一致的情况
    _COLOR_WORDS = ('墙色', '蓝', '黄', '灰', '白', '黑', '红', '绿', '粉', '紫', '橙', '棕', '米', '咖',
                    '银', '金', '咖啡', '丹', '柣', '浅', '深', '高级', '温馨', '贵', '蓝绿', '墨')
    _color_dim = None
    for _d in dim_names:
        if any(w in str(_d) for w in ('颜色', '色')):
            _color_dim = _d
            break

    def _color_tokens(text):
        t = str(text or '')
        out = set()
        for w in _COLOR_WORDS:
            if w in t:
                out.add(w)
        return out

    if _color_dim:
        for _i, _sku in enumerate(skus):
            _cv = str(_sku.get(_color_dim) or '')
            _pv = str(_sku.get('preview') or '')
            if not _cv or not _pv:
                continue
            _cset = _color_tokens(_cv)
            _pset = _color_tokens(_pv)
            if _cset and _pset and not (_cset & _pset):
                warnings.append('preview_color_mismatch:sku%d:%s|%s' % (_i, _cv[:20], _pv.split('/')[-1][:30]))

    blocking = [w for w in warnings if _is_blocking(w)]
    ok = len(blocking) == 0 and len(skus) > 0

    headers = {k: v for k, v in {**hdr, **sku_hdr}.items()}
    return {
        "sheet": pdd,
        "headers": headers,
        "category": category,
        "category_id": cate_id,
        "dimensions": dim_names,
        "product": product,
        "attributes": attributes,
        "skus": skus,
        "sku_count": len(skus),
        "asset_roots": [str(p) for p in roots],
        "settings_root": settings_root,
        "warnings": warnings,
        "blocking_warnings": blocking,
        "single_value_dropped": list(_dropped_single),   # ★ P0-5：被丢弃的单值列（供上架层/用户参考）
        "ok": ok,
    }


if __name__ == "__main__":
    path = sys.argv[1] if len(sys.argv) > 1 else None
    if not path:
        print(json.dumps({"error": "no_path", "ok": False, "warnings": ["no_path"]}))
        sys.exit(1)
    if not Path(path).exists():
        print(json.dumps({"error": "file_not_found", "path": path, "ok": False, "warnings": ["file_not_found"]}))
        sys.exit(1)
    try:
        result = parse(path)
    except Exception as e:
        print(json.dumps({"error": "parse_error", "message": str(e), "ok": False, "warnings": [f"parse_error:{e}"]}, ensure_ascii=False))
        sys.exit(1)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    sys.exit(0 if result.get("ok") else 2)
