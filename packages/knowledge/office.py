"""Create Office deliverables in memory. Do not interpret source strings as formulas or links."""
import base64
import re
from io import BytesIO


def plain(value):
    return re.sub(r'[\x00-\x08\x0b-\x1f\ufffe\uffff]', '', str(value))


def report(task):
    from docx import Document
    from docx.shared import Pt, RGBColor
    from docx.oxml.ns import qn

    doc = Document()
    doc.core_properties.author = 'SparkACEHarness'
    normal = doc.styles['Normal']
    normal.font.name = 'Calibri'
    normal.font.size = Pt(11)
    normal.element.rPr.rFonts.set(qn('w:eastAsia'), 'Microsoft YaHei')
    doc.add_heading('项目资料简报', 0)
    doc.add_paragraph(plain(task['query']))
    doc.add_paragraph(f"本次选取 {len(task['hits'])} 条检索片段，按原文归类。日期为文中提及时间，请核对具体含义。")
    if task.get('answer'):
        doc.add_heading('本地模型综述 · 待核实', 1)
        doc.add_paragraph(plain(task['answer']))
    for kind in ['风险', '待办', '决策', '进展', '摘录']:
        group = [c for c in task['cards'] if c['kind'] == kind]
        if not group:
            continue
        doc.add_heading(kind, 1)
        for c in group:
            p = doc.add_paragraph()
            p.add_run(f"[{c['ref']}]  ").font.color.rgb = RGBColor.from_string('16685C')
            p.add_run(plain(c['text']))
    doc.add_heading('原文索引', 1)
    for i, h in enumerate(task['hits'], 1):
        doc.add_paragraph(plain(f"[{i}] {h['name']} / {h['title']} · {h['location']}"))
    data = BytesIO()
    doc.save(data)
    return data.getvalue()


def register(task):
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter
    book = Workbook()
    book.properties.creator = 'SparkACEHarness'
    sheet = book.active
    sheet.title = '事项台账'
    rows = [['类别', '事项原文', '原文责任人', '提及日期', '引用', '资料名称', '文件或链接', '原文位置']]
    for c in task['cards']:
        hit = task['hits'][c['ref'] - 1]
        rows.append([c['kind'], c['text'], c['owner'], c['date'], f"[{c['ref']}]",
                     hit['name'], hit['title'], hit['location']])
    for i, row in enumerate(rows, 1):
        for j, value in enumerate(row, 1):
            cell = sheet.cell(i, j)
            cell.value = plain(value)
            cell.data_type = 's'
            cell.alignment = Alignment(wrap_text=True, vertical='center')
            cell.font = Font(name='Microsoft YaHei', size=10, bold=i == 1, color='FFFFFF' if i == 1 else '163A34')
            cell.fill = PatternFill('solid', fgColor='176554' if i == 1 else 'F0F7F5' if i % 2 == 0 else 'FFFFFF')
        sheet.row_dimensions[i].height = 27 if i == 1 else min(360, max(54, 18 * (1 + len(row[1]) // 28)))
    for n, width in enumerate([12, 68, 18, 18, 10, 24, 42, 38], 1):
        sheet.column_dimensions[get_column_letter(n)].width = width
    sheet.freeze_panes = 'B2'
    sheet.auto_filter.ref = sheet.dimensions
    data = BytesIO()
    book.save(data)
    return data.getvalue()


def export(task):
    return {fmt: base64.b64encode(writer(task)).decode('ascii')
            for fmt, writer in [('docx', report), ('xlsx', register)] if fmt in task['formats']}
