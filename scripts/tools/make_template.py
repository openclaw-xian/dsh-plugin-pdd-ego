"""生成「素材包标准模板」（通用，不含具体类目数据）

用法：python make_template.py <outDir>
产出：<outDir>/素材包模板/
      ├─ 商品信息.xlsx    4 sheet（表头齐全、数据区空、带下拉）
      ├─ 商品轮播图\ 商品详情\ 预览图\ 白底图\ 商品视频\
      └─ README.txt       一句话说明
"""
import io, os, sys
from openpyxl import Workbook
from openpyxl.utils import get_column_letter
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.workbook.defined_name import DefinedName

OUT = sys.argv[1] if len(sys.argv) > 1 else r'D:\上架素材\拼多多发布'
ROOT = os.path.join(OUT, '素材包模板')
os.makedirs(ROOT, exist_ok=True)

F_HDR = PatternFill('solid', fgColor='FFE699')
F_FILL = PatternFill('solid', fgColor='FCE4D6')
F_GRAY = PatternFill('solid', fgColor='F2F2F2')
FONT_B = Font(bold=True)
FONT_G = Font(color='808080', size=9)
THIN = Border(*[Side(style='thin', color='BFBFBF')] * 4)

DIM_OK = ['颜色', '款式', '尺寸', '规格', '颜色分类', '规格类型', '图案', '花色', '系列']
ATTR_SAMPLE = ['材质', '风格', '工艺', '图案', '产地', '功能特点']   # 示例属性（可删可改）
BUILTIN_SAMPLE = ['颜色分类']                                        # 示例自带区
SELF_DIM = '尺寸'                                                    # 示例自建维度

wb = Workbook()

# ───────────── 1) 填写说明 ─────────────
ws0 = wb.active
ws0.title = '填写说明'
lines = [
    ('拼多多素材包 · 标准模板', ''),
    ('', ''),
    ('[WARN] 这是模板，不是真实素材包', '请先复制一份再填，别直接改这份'),
    ('', ''),
    ('① 只填「拼多多」sheet', '第 5 行起，一行 = 一个 SKU 组合；橙色格子就是待填区'),
    ('② 图片不用写文件名', '丢进 商品轮播图\\ 商品详情\\ 预览图\\ 目录即可自动上传'),
    ('③ 属性列有下拉', '从「选项_pdd」中取候选；没有下拉的说明该属性需要自由输入'),
    ('④ 规格区两段', '左段=类目自带区（灰·不可改，如颜色分类）；右段=自建维度（白·可下拉，如尺寸）'),
    ('⑤ 自建维度别和自带区同义', '自带区是「颜色分类」→ 自建维度用「尺寸/规格」，别再写「颜色」'),
    ('⑥ 参考价要高于最贵单买价', '否则 read_excel 会拒（ref_price_not_greater_than_max_single）'),
    ('⑦ 规格编码不能重复', '建议按「颜色+尺寸」组合生成，如 CLOTH-米白-140'),
    ('⑧ 一个包只留一个 商品信息.xlsx', '备份请放到包外面（否则可能读到备份）'),
    ('', ''),
    ('填完怎么用', 'pdd_ego_xlsx_to_product({assets:"<本目录>"}) → pdd_ego_run_listing(...)'),
    ('完整规范', 'docs/素材包出包规范.md'),
]
for i, (a, b) in enumerate(lines, start=1):
    ws0.cell(row=i, column=1, value=a)
    ws0.cell(row=i, column=2, value=b)
ws0.cell(row=1, column=1).font = Font(bold=True, size=13)
ws0.column_dimensions['A'].width = 34
ws0.column_dimensions['B'].width = 92

# ───────────── 2) 素材包设置 ─────────────
ws1 = wb.create_sheet('素材包设置')
for i, (k, v) in enumerate([
    ('根目录', ROOT),
    ('店铺', '<填店铺名>'),
    ('商品号', '<填商品号>'),
    ('类目', '<填类目完整路径，如 居家布艺 > 餐桌布艺 > 桌布>台布>'),
    ('说明', '图片目录：商品轮播图 / 商品详情 / 预览图（根级）'),
], start=1):
    ws1.cell(row=i, column=1, value=k)
    ws1.cell(row=i, column=2, value=v)
ws1.column_dimensions['A'].width = 14
ws1.column_dimensions['B'].width = 80

# ───────────── 3) 拼多多 ─────────────
ws = wb.create_sheet('拼多多')
ws['A1'] = '拼多多 | platform=pdd | <类目路径> | cateId=<填 catId>'
ws['A1'].font = FONT_G
ws['A1'].fill = F_GRAY

fixed_head = ['★ 商品标识', '★ 商品轮播图', '★ 商品标题', '品牌']
tail_head = ['★ 商品参考价', '商品详情']
col = 1
for name in fixed_head:
    c = ws.cell(row=2, column=col, value=name); c.font, c.fill, c.border = FONT_B, F_HDR, THIN; col += 1
for name in ATTR_SAMPLE:
    c = ws.cell(row=2, column=col, value=name); c.font, c.fill, c.border = FONT_B, F_HDR, THIN; col += 1
spec_names = BUILTIN_SAMPLE + [SELF_DIM]
spec_col = col
n_spec = len(spec_names)
ws.merge_cells(start_row=2, start_column=spec_col, end_row=2, end_column=spec_col + n_spec - 1)
c = ws.cell(row=2, column=spec_col, value='商品规格'); c.font, c.fill = FONT_B, F_HDR
for k in range(n_spec):
    ws.cell(row=2, column=spec_col + k).border = THIN
sku_col = spec_col + n_spec
for name in ['★ 预览图文件名', '★ 库存', '★ 拼单价', '★ 单买价', '规格编码', '商品编码']:
    c = ws.cell(row=2, column=sku_col, value=name); c.font, c.fill, c.border = FONT_B, F_HDR, THIN; sku_col += 1
ref_col = sku_col
for name in tail_head:
    c = ws.cell(row=2, column=ref_col, value=name); c.font, c.fill, c.border = FONT_B, F_HDR, THIN; ref_col += 1
last_col = ref_col - 1

for i, nm in enumerate(spec_names):
    c = ws.cell(row=3, column=spec_col + i, value=nm); c.font = FONT_B
    if nm in BUILTIN_SAMPLE:
        c.fill = F_GRAY
for k, name in enumerate(['★ 预览图文件名', '★ 库存', '★ 拼单价', '★ 单买价', '规格编码', '商品编码']):
    ws.cell(row=3, column=spec_col + n_spec + k, value=name).font = FONT_B
for cidx in range(1, last_col + 1):
    ws.cell(row=3, column=cidx).border = THIN

KEY = {'★ 商品标识': '__productId', '★ 商品轮播图': 'mainImages', '★ 商品标题': 'title', '品牌': 'brand',
       '★ 预览图文件名': 'skuPreviewImage', '★ 库存': 'skuStock', '★ 拼单价': 'skuGroupPrice',
       '★ 单买价': 'skuSinglePrice', '规格编码': 'skuCode', '商品编码': 'goodsCode',
       '★ 商品参考价': 'referencePrice', '商品详情': 'detailImages'}
dim_idx = 0
for cidx in range(2, last_col + 1):
    r2v = ws.cell(row=2, column=cidx).value
    r3v = ws.cell(row=3, column=cidx).value
    if r2v and not r3v:
        name = str(r2v).strip()
        k = KEY.get(name, name)
        ws.cell(row=4, column=cidx, value='{"key":"' + k + '","required":' + ('true' if name.startswith('★') else 'false') + '}').font = FONT_G
    elif r3v:
        name = str(r3v).strip()
        if name in BUILTIN_SAMPLE:
            k = name
        elif dim_idx < 2:
            k = '__skuSpecType' + str(dim_idx + 1); dim_idx += 1
        else:
            k = KEY.get(name, name)
        ws.cell(row=4, column=cidx, value='{"key":"' + k + '","required":' + ('true' if name.startswith('★') else 'false') + '}').font = FONT_G
ws.row_dimensions[4].hidden = True

for r in range(5, 25):
    for cidx in range(1, last_col + 1):
        ws.cell(row=r, column=cidx).fill = F_FILL
ws.column_dimensions['A'].width = 18
ws.column_dimensions['B'].width = 34
ws.column_dimensions['C'].width = 30
for cidx in range(4, last_col + 1):
    ws.column_dimensions[get_column_letter(cidx)].width = 15

# ───────────── 4) 选项_pdd ─────────────
ws2 = wb.create_sheet('选项_pdd')
oc = 1
for name in ATTR_SAMPLE:
    ws2.cell(row=1, column=oc, value=name).font = FONT_B
    for i, v in enumerate(['示例值1', '示例值2', '示例值3'], start=2):
        ws2.cell(row=i, column=oc, value=v)
    ws2.column_dimensions[get_column_letter(oc)].width = 16
    oc += 1
dim_opt_start = oc
for d in DIM_OK:
    ws2.cell(row=1, column=oc, value='维度:' + d)
    ws2.cell(row=2, column=oc, value=d)
    ws2.column_dimensions[get_column_letter(oc)].width = 12
    oc += 1

# 属性列下拉（示例）
for idx, name in enumerate(ATTR_SAMPLE):
    col_idx = 5 + idx
    occ = 1 + idx
    dn = '_tpl_c%d' % col_idx
    wb.defined_names.add(DefinedName(dn, attr_text="'选项_pdd'!$%s$2:$%s$4" % (get_column_letter(occ), get_column_letter(occ))))
    dv = DataValidation(type='list', formula1='=' + dn, allow_blank=True)
    ws.add_data_validation(dv)
    dv.sqref = '%s5:%s200' % (get_column_letter(col_idx), get_column_letter(col_idx))

# 自建维度下拉
dn_dim = '_tpl_dims'
wb.defined_names.add(DefinedName(dn_dim, attr_text="'选项_pdd'!$%s$2:$%s$2" % (
    get_column_letter(dim_opt_start), get_column_letter(dim_opt_start + len(DIM_OK) - 1))))
dv = DataValidation(type='list', formula1='=' + dn_dim, allow_blank=True)
ws.add_data_validation(dv)
dv.sqref = '%s3' % get_column_letter(spec_col + len(BUILTIN_SAMPLE))

xlsx = os.path.join(ROOT, '商品信息.xlsx')
wb.save(xlsx)
for d in ['商品轮播图', '商品详情', '预览图', '白底图', '商品视频']:
    os.makedirs(os.path.join(ROOT, d), exist_ok=True)
io.open(os.path.join(ROOT, 'README.txt'), 'w', encoding='utf-8').write(
    '拼多多素材包标准模板\n'
    '==================\n'
    '1. 复制整个目录一份，改名为你的商品包\n'
    '2. 打开 商品信息.xlsx → 在「拼多多」sheet 的 R5 起填\n'
    '3. 图片丢进 商品轮播图/ 商品详情/ 预览图/ 目录（不用写文件名）\n'
    '4. 填完：pdd_ego_xlsx_to_product({assets:"<本目录>"})\n'
    '5. 再：pdd_ego_run_listing({space, product, freightTemplate})\n'
    '\n'
    '完整规范：docs/素材包出包规范.md\n'
)
print('模板已生成:', ROOT)
print('  xlsx:', xlsx)
print('  目录: 商品轮播图 商品详情 预览图 白底图 商品视频 + README.txt')
print('  属性列(示例):', ATTR_SAMPLE)
print('  规格区: 自带区=%s 自建维度=%s' % (BUILTIN_SAMPLE, SELF_DIM))
