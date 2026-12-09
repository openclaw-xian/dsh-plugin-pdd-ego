"""拼多多类目侦察 → 素材包生成器（格式对齐「地毯-店2-链2」，4 sheet + named-range 下拉）

用法: python make_pack.py <category-profile.json> <outDir> [shop] [spu]
"""
import io, os, json, sys
from openpyxl import Workbook
from openpyxl.utils import get_column_letter
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.workbook.defined_name import DefinedName

PROFILE = sys.argv[1] if len(sys.argv) > 1 else ''
OUT = sys.argv[2] if len(sys.argv) > 2 else ''
SHOP = sys.argv[3] if len(sys.argv) > 3 else ''
SPU = sys.argv[4] if len(sys.argv) > 4 else ''
if not PROFILE or not OUT:
    sys.exit('用法: make_pack.py <profile.json> <outDir> [shop] [spu]')

prof = json.load(io.open(PROFILE, encoding='utf-8'))

# ★ B6-复：侦察时若记录了类目不一致 → 出包前明确警告（不静默忽略）
if isinstance(prof, dict) and prof.get('reconError'):
    print('[make_pack] [WARN] 类目不一致：' + str(prof.get('reconError'))[:160])
    print('[make_pack] [WARN] 请先核对该包的类目，否则上架会错类目')
os.makedirs(OUT, exist_ok=True)

# ── 样式 ──
F_HDR = PatternFill('solid', fgColor='FFE699')
F_FILL = PatternFill('solid', fgColor='FCE4D6')
F_GRAY = PatternFill('solid', fgColor='F2F2F2')
FONT_B = Font(bold=True)
FONT_G = Font(color='808080', size=9)
THIN = Border(*[Side(style='thin', color='BFBFBF')] * 4)

DIM_OK = ['颜色', '款式', '尺寸', '规格', '颜色分类', '规格类型', '图案', '花色', '系列']
DIM_LABEL = {'颜色': '颜色', '款式': '款式', '尺寸': '尺寸', '规格': '规格', '颜色分类': '颜色分类',
             '规格类型': '规格类型', '图案': '图案', '花色': '花色', '系列': '系列'}


def canon(x):
    sx = str(x or '')
    if sx in DIM_OK:
        return sx
    for c in DIM_OK:
        if c in sx:
            return c
    return sx


attrs = [a for a in (prof.get('attrs') or []) if (a.get('control') or '') != 'brand']
attrs = [a for a in attrs if a.get('label')]
attr_names = [a.get('label') for a in attrs]

# ★★ 出包报告2 2026-12-09（P0-2）：**复合属性展开成 N 列**
#   实测：踢脚线的「尺寸」= 长 × 宽 × 厚（mm），一个 form item 内 3 个输入框
#   → 包里生成 3 列：`*尺寸-长` / `*尺寸-宽` / `*尺寸-厚`
#   R4 元数据带 sub：{"key":"尺寸","sub":"长"}，read_excel 会合成 {"尺寸": {"长":..,"宽":..,"厚":..}}
attr_cols = []        # [{'col': 列名, 'key': 属性名, 'sub': 子字段}]
composite_of = {}     # 列名 -> (属性名, 子字段)
for _a in attrs:
    _nm = _a.get('label')
    if (_a.get('control') or '') == 'composite' and (_a.get('subFields') or []):
        for _sub in _a.get('subFields'):
            # subFields 可能是字符串，也可能是 {'ph': '长'}
            _sv = _sub.get('ph') if isinstance(_sub, dict) else _sub
            _sv = str(_sv or '').strip() or 'f%d' % (len(attr_cols) + 1)
            _cname = '%s-%s' % (_nm, _sv)
            attr_cols.append({'col': _cname, 'key': _nm, 'sub': _sv})
            composite_of[_cname] = (_nm, _sv)
    else:
        attr_cols.append({'col': _nm, 'key': _nm, 'sub': ''})

# 维度候选（页面 specTypes 里能对上的 DIM_OK 词）
# ★★ 出包报告2 2026-12-09（P0-2 补充）：**复合属性名不能当维度**
#   实测：踢脚线 specTypes = ['尺寸','颜色']，但「尺寸」实际是**属性**（长×宽×厚 mm）
#   → 原来 dims 会得到 ['颜色','尺寸']，但 SKU 表只有颜色一组值 → 预检报
#   「dimensions=2 组值=1」→ build_product rc=2 直接失败
_composite_names = {str(a.get('label')).strip() for a in attrs if (a.get('control') or '') == 'composite'}
raw_dims = [x for x in (prof.get('specTypes') or []) if str(x).strip() not in _composite_names]
_DIM_PRIORITY = ['颜色', '尺寸', '规格', '图案', '花色', '系列', '颜色分类', '规格类型', '款式']
# 先收集 specTypes 里能对上的
_pool = []
for x in raw_dims:
    c = canon(x)
    if c in DIM_OK and c not in _pool:
        _pool.append(c)
# ★ 按优先级排序（款式/型号这类「有些类目没有」的放最后）：
#   实测入户地垫页面没有「款式」规格类型，选了会 no_match
_pool.sort(key=lambda x: _DIM_PRIORITY.index(x) if x in _DIM_PRIORITY else 99)
# ★ 只有 specTypes 一个都没命中时才用 DIM_PRIORITY 兜底；
#   否则会把页面上不存在的「款式」也加进来，→ 上架时 no_match
if not _pool:
    for c in _DIM_PRIORITY:
        if c not in _pool and c not in _composite_names:
            _pool.append(c)
dims = _pool[:2]

wb = Workbook()

# ═══════════════════ 1) 填写说明 ═══════════════════
ws0 = wb.active
ws0.title = '填写说明'
rows = [
    ('怎么填（拼多多类目侦察素材包）', ''),
    ('', ''),
    ('① 只填「拼多多」sheet', '第 5 行起，一行 = 一个 SKU 组合；橙色区就是要填的'),
    ('② 图片不用写文件名', '把图丢进 商品轮播图\\ 商品详情\\ 预览图\\ 就会自动全部上传'),
    ('②b 预览图 = SKU 规格图', '预览图目录里放的是「每个 SKU 一行一张」的规格小图，不是商品预览大图'),
    ('②d 【自带区只填数字】', '尺码/净含量/包装规格/厚度等自带区，数值框只收数字（填 10 而不是 10片/盒）；填了带单位的文本会被平台拒绝。'),
    ('③ 属性有下拉', '从「选项_pdd」sheet 里来，直接选；没有下拉的说明平台是自由输入'),
    ('④ 商品规格（维度）', '在「商品规格」下面 R3 的格子选（颜色/尺寸/款式…）；选好后再填 R5 起的维度值'),
    ('⑤ 类目自带规格区', '如「颜色分类」「厚度」：素材包不用管，上架时脚本会自动探测并填进去'),
    ('⑥ 填完', 'pdd_ego_xlsx_to_product({assets:"<本目录>"}) → pdd_ego_run_listing'),
    ('数值型属性只填数字', '如厚度填 2 不要填 2mm；read_excel 会自动剥单位，但填纯数字更稳'),
    ('', ''),
    ('类目', prof.get('category') or ''),
    ('catId', str(prof.get('catId') or '')),
    ('属性数', str(len(attrs))),
    ('规格类型候选', ' / '.join(dims + [x for x in raw_dims if canon(x) not in dims][:12])),
]
for i, (a, b) in enumerate(rows, start=1):
    ca = ws0.cell(row=i, column=1, value=a)
    ws0.cell(row=i, column=2, value=b)
    if i == 1:
        ca.font = Font(bold=True, size=13)
ws0.column_dimensions['A'].width = 30
ws0.column_dimensions['B'].width = 90

# ═══════════════════ 2) 素材包设置 ═══════════════════
ws1 = wb.create_sheet('素材包设置')
ws1['A1'] = '根目录'
ws1['B1'] = OUT
ws1['A2'] = '店铺'
ws1['B2'] = SHOP
ws1['A3'] = '商品号'
ws1['B3'] = SPU
ws1['A4'] = '说明'
ws1['B4'] = '图片目录：商品轮播图 / 商品详情 / 预览图（根级）'
ws1.column_dimensions['A'].width = 14
ws1.column_dimensions['B'].width = 70

# ═══════════════════ 3) 拼多多（主 sheet）═══════════════════
ws = wb.create_sheet('拼多多')

# R1 标题行
ws['A1'] = '拼多多 | platform=pdd | ' + (prof.get('category') or '') + ' | cateId=' + str(prof.get('catId') or '')
ws['A1'].font = FONT_G
ws['A1'].fill = F_GRAY

# R2 商品级列：标识/轮播图/标题/品牌/属性…/商品规格(合并)/参考价/详情
fixed_head = ['★ 商品标识', '★ 商品轮播图', '★ 商品标题', '品牌']
tail_head = ['★ 商品参考价', '商品详情']
col = 1
for name in fixed_head:
    c = ws.cell(row=2, column=col, value=name)
    c.font, c.fill, c.border = FONT_B, F_HDR, THIN
    col += 1
attr_start = col
for _ac in attr_cols:
    c = ws.cell(row=2, column=col, value=_ac['col'])
    c.font, c.fill, c.border = FONT_B, F_HDR, THIN
    col += 1
attr_end = col - 1
# 商品规格：列数按「自带区 + 自建维度」实际数量来（点几个规格类型就留几个位）
builtin = [str(z.get('label')).strip() for z in (prof.get('builtinZones') or []) if z and z.get('label')]
builtin = [b for b in builtin if b and b not in ('全屏编辑', '已启用', '库存扣减方式', '元')]
if builtin:
    # ★ 自建维度要避开自带区的同义词：
    #   自带区是「颜色分类」时不要再给「颜色」（用户实测：颜色分类填了值，颜色维度就多余了）
    def _same_group(a, b):
        a = str(a or '')
        b = str(b or '')
        if not a or not b:
            return False
        return a == b or a in b or b in a

    _cand = [d for d in dims if not any(_same_group(d, b) for b in builtin)]
    spec_names = builtin + (_cand[:1] if _cand else [])
    if not _cand:
        spec_names = builtin[:]
else:
    spec_names = dims[:2]
n_spec = max(1, len(spec_names))
spec_col = col
ws.merge_cells(start_row=2, start_column=spec_col, end_row=2, end_column=spec_col + n_spec - 1)
c = ws.cell(row=2, column=spec_col, value='商品规格')
c.font, c.fill = FONT_B, F_HDR
for k in range(n_spec):
    ws.cell(row=2, column=spec_col + k).border = THIN
skucol = spec_col + n_spec
for name in ['★ 预览图文件名', '★ 库存', '★ 拼单价', '★ 单买价', '规格编码', '商品编码']:
    c = ws.cell(row=2, column=skucol, value=name)
    c.font, c.fill, c.border = FONT_B, F_HDR, THIN
    skucol += 1
ref_col = skucol
for name in tail_head:
    c = ws.cell(row=2, column=ref_col, value=name)
    c.font, c.fill, c.border = FONT_B, F_HDR, THIN
    ref_col += 1
last_col = ref_col - 1

# R3 SKU 级行：商品规格下面 = 自带区 + 自建维度；SKU 字段从 spec_col + n_spec 开始（与 R2 对齐）
for i, nm in enumerate(spec_names):
    _c = ws.cell(row=3, column=spec_col + i, value=nm)
    _c.font = FONT_B
    if nm in builtin:
        _c.fill = F_GRAY   # 自带区：页面固定，不可改（灰色提示）
for k, name in enumerate(['★ 预览图文件名', '★ 库存', '★ 拼单价', '★ 单买价', '规格编码', '商品编码']):
    ws.cell(row=3, column=spec_col + n_spec + k, value=name).font = FONT_B
for cidx in range(1, last_col + 1):
    ws.cell(row=3, column=cidx).border = THIN

# R4 元数据（隐藏）
KEY = {'★ 商品标识': '__productId', '★ 商品轮播图': 'mainImages', '★ 商品标题': 'title', '品牌': 'brand',
       '★ 预览图文件名': 'skuPreviewImage', '★ 库存': 'skuStock', '★ 拼单价': 'skuGroupPrice',
       '★ 单买价': 'skuSinglePrice', '规格编码': 'skuCode', '商品编码': 'goodsCode',
       '★ 商品参考价': 'referencePrice', '商品详情': 'detailImages'}
dim_idx = 0
# ★★ 出包报告2 2026-12-09（P0-1）：**记下「属性名 → 实际列号」映射**
#   原来绑下拉时用 `4 + attr_names.index(name)` 硬算，
#   但 D=品牌、属性列从 E(5) 开始 → 差一格 → **所有下拉整体错位**
#   （实测：F5「*尺寸」弹出的是材质的候选）。
#   现在：写表头时就记下真实列号，绑 DV 时查表，不再算术。
col_of = {}
for cidx in range(2, last_col + 1):
    r2v = ws.cell(row=2, column=cidx).value
    r3v = ws.cell(row=3, column=cidx).value
    if r2v and not r3v:     # ★ 规格区那几列 r2 是合并的「商品规格」，必须让 r3 优先
        name = str(r2v).strip()
        col_of[name] = cidx   # ★ 真实列号（不管后面加不加 `* `）

        # ★★ P0-2：复合属性的展开列（如 `尺寸-长`）
        #   key 用**父属性名**（`尺寸`）+ sub（`长`），read_excel 据此合成
        #   {"尺寸": {"长": .., "宽": .., "厚": ..}}
        _comp = composite_of.get(name)
        _real = _comp[0] if _comp else name
        k = _real if _comp else KEY.get(name, name)
        # ★ B8：属性列用 profile.required（平台标「重要」= 必填），不是只看 ★ 前缀
        _meta = next((a for a in (prof.get("attrs") or []) if str(a.get("label") or "").strip() == _real), None)
        _req = True if name.startswith("★") else bool(_meta and _meta.get("required"))
        _mj = '{"key":"' + k + '"'
        if _comp:
            _mj += ',"sub":"' + _comp[1] + '"'
        _mj += ',"required":' + ("true" if _req else "false") + "}"
        ws.cell(row=4, column=cidx, value=_mj).font = FONT_G
        if _req and not name.startswith("★"):
            ws.cell(row=2, column=cidx, value="* " + name)   # 必填属性表头加 *
    elif r3v:
        name = str(r3v).strip()
        if name in builtin:
            k = name                              # 自带区：key 用属性名本身（照「地毯-店2-链2」）
        elif dim_idx < max(0, n_spec - len(builtin)):
            # ★ 修：原来硬编码 < 2，会把「预览图文件名」这种 R3 重复表头也吃成 __skuSpecType2
            #   （只有 1 个自建维度 + 自带区时触发，如地毯）；按实际自建维度列数判断
            k = '__skuSpecType' + str(dim_idx + 1)
            dim_idx += 1
        else:
            k = KEY.get(name, name)
        ws.cell(row=4, column=cidx, value='{"key":"' + k + '","required":' + ('true' if name.startswith('★') else 'false') + '}').font = FONT_G
ws.row_dimensions[4].hidden = True

# R5~R24 待填
for r in range(5, 25):
    for cidx in range(1, last_col + 1):
        ws.cell(row=r, column=cidx).fill = F_FILL

# 列宽
ws.column_dimensions['A'].width = 18
ws.column_dimensions['B'].width = 34
ws.column_dimensions['C'].width = 30
for cidx in range(4, last_col + 1):
    ws.column_dimensions[get_column_letter(cidx)].width = 15

# ═══════════════════ 4) 选项_pdd（候选值 + named range 下拉）═══════════════════
ws2 = wb.create_sheet('选项_pdd')
opt_cols = []   # (属性名 or 维度名, 列号)
oc = 1
for name in attr_names:
    a = next((x for x in attrs if x.get('label') == name), {})
    opts = [o for o in (a.get('options') or []) if isinstance(o, str) and o.strip()]
    ws2.cell(row=1, column=oc, value=name).font = FONT_B
    for i, o in enumerate(opts[:200], start=2):
        ws2.cell(row=i, column=oc, value=o)
    opt_cols.append((name, oc, len(opts)))
    ws2.column_dimensions[get_column_letter(oc)].width = 18
    oc += 1
# 维度候选列（颜色/尺寸…）
dim_opt_start = oc
for d in DIM_OK:
    ws2.cell(row=1, column=oc, value='维度:' + d)
    for i, o in enumerate([d], start=2):
        ws2.cell(row=i, column=oc, value=o)
    ws2.column_dimensions[get_column_letter(oc)].width = 14
    oc += 1

# 属性列下拉（DV 引用 named range）
for (name, occ, n_opts) in opt_cols:
    if n_opts < 2:
        continue
    try:
        # ★ 查表（不再用 4 + index 硬算）
        col_idx = col_of.get(name)
        if not col_idx:
            print('  [dv skip] 找不到列号:', name)
            continue
        dn_name = '_opt_c%d' % col_idx
        attr_text = "'选项_pdd'!$%s$2:$%s$%d" % (get_column_letter(occ), get_column_letter(occ), n_opts + 1)
        wb.defined_names.add(DefinedName(dn_name, attr_text=attr_text))
        dv = DataValidation(type='list', formula1='=' + dn_name, allow_blank=True)
        ws.add_data_validation(dv)
        dv.sqref = '%s5:%s200' % (get_column_letter(col_idx), get_column_letter(col_idx))
    except Exception as e:
        print('  [dv skip]', name, e)

# 维度下拉（R3 两格）：候选 = DIM_OK
try:
    dn_dim = '_opt_dims'
    wb.defined_names.add(DefinedName(dn_dim, attr_text="'选项_pdd'!$%s$2:$%s$%d" % (
        get_column_letter(dim_opt_start), get_column_letter(dim_opt_start + len(DIM_OK) - 1), len(DIM_OK) + 1)))
    # ★ 只给「自建维度」那几格加下拉；自带区（颜色分类/厚度）是页面固定的，不能改
    for i, nm in enumerate(spec_names):
        if nm in builtin:
            continue
        cidx = spec_col + i
        dv = DataValidation(type='list', formula1='=' + dn_dim, allow_blank=True)
        ws.add_data_validation(dv)
        dv.sqref = '%s3' % get_column_letter(cidx)
except Exception as e:
    print('  [dv dim skip]', e)

# ═══════════════════ 保存 + 目录 ═══════════════════
xlsx = os.path.join(OUT, '商品信息.xlsx')
wb.save(xlsx)
for d in ['商品轮播图', '商品详情', '预览图', '白底图', '商品视频']:
    os.makedirs(os.path.join(OUT, d), exist_ok=True)

print('素材包已生成:', OUT)
print('  sheet = 4（填写说明 / 素材包设置 / 拼多多 / 选项_pdd）')
print('  属性列 =', len(attrs), '｜维度 =', dims, '｜属性下拉 =', sum(1 for (n, c, k) in opt_cols if k >= 2))
