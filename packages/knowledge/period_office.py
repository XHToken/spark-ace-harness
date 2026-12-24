"""Local verified exports for a scoped daily series."""
import base64
from io import BytesIO
from datetime import date
from office import plain


def workbook(result):
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter
    from openpyxl.chart import LineChart, Reference
    book=Workbook()
    book.remove(book.active)
    book.properties.creator='SparkACEHarness'
    table=result['table']
    keys=[f['key'] for f in table['fields']]
    titles=[f['label'] for f in table['fields']]

    def sheet(name,headers,rows,widths):
        ws=book.create_sheet(name)
        ws.sheet_view.showGridLines=False
        for i,values in enumerate([headers,*rows],1):
            for j,value in enumerate(values,1):
                cell=ws.cell(i,j)
                if isinstance(value,str):
                    cell.value=plain(value)
                    cell.data_type='s'
                else:
                    cell.value=value
                    if isinstance(value,date):
                        cell.number_format='yyyy-mm-dd'
                    elif isinstance(value,int):
                        cell.number_format='#,##0'
                cell.alignment=Alignment(vertical='center',wrap_text=True)
                cell.font=Font(name='Microsoft YaHei',size=10,bold=i==1,color='FFFFFF' if i==1 else '163642')
                cell.fill=PatternFill('solid',fgColor='116959' if i==1 else 'E9F5F3' if i%2==0 else 'FFFFFF')
            ws.row_dimensions[i].height=34 if name!='统计口径' else 54
        ws.auto_filter.ref=ws.dimensions
        ws.freeze_panes='B2'
        for i,width in enumerate(widths,1):
            ws.column_dimensions[get_column_letter(i)].width=width
        return ws

    rows=[]
    for r in table['rows']:
        rows.append([date.fromisoformat(r['day']),*[r['values'].get(k) for k in keys],len(r['refs']),
                     r.get('selected'),r['status']])
    data=sheet('逐日指标',['业务日期',*titles,'版本数','采用编号','核对说明'],rows,
               [17,*[21 for _ in keys],12,14,58])
    versions=[]
    for n,r in enumerate(table['versions'],1):
        versions.append([n,date.fromisoformat(r['day']),*[r['values'].get(k) for k in keys],
                         '是' if r['chosen'] else '否',r['sent'],r['subject']])
    sheet('全部版本',['编号','业务日期',*titles,'采用','邮件时间','来源标题'],versions,[11,17,*[21 for _ in keys],10,33,67])
    notes=[['产品',table['series']],['覆盖',table['coverage']],
           ['日期','正文声明的统计日期。近 N 天默认截至昨天。缺报时留空，不补零。'],
           ['版本','优先日终，再按可用的邮件时间选较晚版本。无法判定先后时冲突指标留空，详见全部版本。'],
           ['口径','UV 与活跃 UV 分列，不跨日求和。累计用户取最后可用快照。平均值只计算有效日期。']]
    notes.extend(['摘要',line] for line in result['answer'].split('\n\n')[0].splitlines())
    sheet('统计口径',['项目','内容'],notes,[20,105])
    if len(rows)>1:
        charts=book.create_sheet('趋势图')
        charts.sheet_view.showGridLines=False
        for n,title in enumerate(titles):
            chart=LineChart()
            chart.title=title
            chart.legend=None
            chart.width,chart.height=24,9
            chart.display_blanks='gap'
            chart.add_data(Reference(data,min_col=n+2,min_row=1,max_row=len(rows)+1),titles_from_data=True)
            chart.set_categories(Reference(data,min_col=1,min_row=2,max_row=len(rows)+1))
            chart.x_axis.numFmt='mm-dd'
            chart.x_axis.tickLblSkip=max(1,len(rows)//12)
            chart.series[0].graphicalProperties.line.solidFill='147666'
            charts.add_chart(chart,'B'+str(2+19*n))
    output=BytesIO()
    book.save(output)
    return output.getvalue()


def brief(result):
    from docx import Document
    book=Document()
    book.core_properties.author='SparkACEHarness'
    report=result['table']
    book.add_heading(plain(report['series'])+' · 日报统计',0)
    book.add_paragraph(plain(result['answer']))
    book.add_paragraph('按业务日整理。缺报及未解决的冲突不补零。日期与版本详见 Excel。')
    grid=book.add_table(rows=1,cols=len(report['fields'])+2)
    grid.style='Table Grid'
    for c,v in zip(grid.rows[0].cells,['日期',*[f['label'] for f in report['fields']],'说明']):
        c.text=v
    for r in report['rows']:
        cells=grid.add_row().cells
        cells[0].text=r['day']
        for c,f in zip(cells[1:],report['fields']):
            value=r['values'].get(f['key'])
            c.text='—' if value is None else str(value)
        cells[-1].text=r['status']
    stream=BytesIO()
    book.save(stream)
    return stream.getvalue()


def export(result,fmt):
    fn={'xlsx':workbook,'docx':brief}[fmt]
    return base64.b64encode(fn(result)).decode('ascii')
