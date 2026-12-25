"""Thin document extraction and Office export helper using the managed Python runtime."""
import base64
import email
from email import policy
import io
import json
import re
import sys
import zipfile
from pathlib import Path

MAX_ARCHIVE_UNCOMPRESSED = 80 << 20
MAX_FILE_BYTES = 24 << 20
MAX_CHARS = 500_000
MAX_MAIL_BYTES = 24 << 20


def unpack_mail(raw):
    """Unpack Coremail cmms v1/CMCD Zstandard data into an EML payload."""
    if not raw.startswith(b"cmms"):
        if re.match(rb"^[A-Za-z][\w-]*:", raw):
            return raw
        raise ValueError("unsupported Coremail data header")
    if len(raw) < 96 or int.from_bytes(raw[4:8], "little") != 1:
        raise ValueError("invalid Coremail data header")
    expected = int.from_bytes(raw[16:20], "little")
    if expected <= 0 or expected > MAX_MAIL_BYTES:
        raise ValueError("Coremail message size exceeds limit")
    import zstandard
    payload = bytearray()
    offset = 64
    while True:
        header = raw[offset:offset + 32]
        if len(header) != 32 or header[:4] != b"CMCD":
            raise ValueError("invalid Coremail data block")
        size = int.from_bytes(header[4:8], "little")
        packed = int.from_bytes(header[8:12], "little")
        offset += 32
        if not size and not packed:
            break
        if size <= 0 or packed <= 0 or size > 16 << 20 or packed > 16 << 20:
            raise ValueError("invalid Coremail data block size")
        chunk = raw[offset:offset + packed]
        if len(chunk) != packed:
            raise ValueError("truncated Coremail data block")
        offset += packed
        plain = zstandard.ZstdDecompressor(max_window_size=32768).decompress(chunk, max_output_size=size + 1)
        if len(plain) != size:
            raise ValueError("Coremail data decompression failed")
        payload.extend(plain)
        if len(payload) > expected + 15:
            raise ValueError("Coremail data exceeds declared size")
    if len(payload) < expected:
        raise ValueError("incomplete Coremail message")
    result = bytes(payload[:expected])
    if not re.match(rb"^[A-Za-z][\w-]*:", result):
        result = bytes(value ^ 28 for value in result)
    if not re.match(rb"^[A-Za-z][\w-]*:", result):
        raise ValueError("Coremail payload is not an EML message")
    return result


def clean_text(text):
    return re.sub(r"[\x00-\x08\x0b-\x1f]", " ", text or "").strip()


def extract_bytes(suffix, raw):
    suffix = suffix.lower()
    if len(raw) > MAX_FILE_BYTES:
        raise ValueError(f"File exceeds {MAX_FILE_BYTES // (1024 * 1024)} MiB limit")
    if suffix == ".data":
        raw = unpack_mail(raw)
        suffix = ".eml"
    elif suffix == ".emlx":
        # Apple Mail stores a byte count and optional plist before the EML.
        marker = raw.find(b"\nFrom:")
        if marker >= 0:
            raw = raw[marker + 1:]
        suffix = ".eml"
    elif suffix == ".mbox":
        sections = []
        for index, part in enumerate(raw.split(b"\nFrom ")):
            message = part if index == 0 else b"From " + part
            if not re.search(rb"\r?\n\r?\n", message):
                continue
            sections.extend(extract_bytes(".eml", message))
        return sections
    if suffix in (".docx", ".xlsx", ".pptx"):
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            if sum(info.file_size for info in archive.infolist()) > MAX_ARCHIVE_UNCOMPRESSED:
                raise ValueError("Office archive uncompressed size exceeds safety limit")

    sections = []
    total_chars = 0

    def add(location, text):
        nonlocal total_chars
        cleaned = clean_text(text)
        if not cleaned:
            return
        if total_chars + len(cleaned) > MAX_CHARS:
            remaining = MAX_CHARS - total_chars
            if remaining > 0:
                sections.append({"location": location, "text": cleaned[:remaining]})
                total_chars = MAX_CHARS
            return
        sections.append({"location": location, "text": cleaned})
        total_chars += len(cleaned)

    if suffix == ".pdf":
        from pypdf import PdfReader

        reader = PdfReader(io.BytesIO(raw))
        for idx, page in enumerate(reader.pages, 1):
            add(f"p.{idx}", page.extract_text() or "")
            if total_chars >= MAX_CHARS:
                break
    elif suffix == ".docx":
        from docx import Document

        doc = Document(io.BytesIO(raw))
        for idx, para in enumerate(doc.paragraphs, 1):
            add(f"¶{idx}", para.text)
        for t_idx, table in enumerate(doc.tables, 1):
            for r_idx, row in enumerate(table.rows, 1):
                cells = [clean_text(cell.text) for cell in row.cells]
                if any(cells):
                    add(f"T{t_idx}·R{r_idx}", " | ".join(cells))
    elif suffix == ".xlsx":
        from openpyxl import load_workbook

        wb = load_workbook(io.BytesIO(raw), read_only=True, data_only=True, keep_links=False)
        try:
            for sheet in wb.worksheets:
                if (sheet.max_column or 0) > 512:
                    raise ValueError(f"Sheet {sheet.title} exceeds 512 columns")
                for r_idx, row in enumerate(sheet.iter_rows(values_only=True), 1):
                    if r_idx > 25000 or total_chars >= MAX_CHARS:
                        break
                    cells = [str(v).strip() if v is not None else "" for v in row]
                    if any(cells):
                        add(f"{sheet.title}·R{r_idx}", " | ".join(cells).strip(" |"))
        finally:
            wb.close()
    elif suffix == ".pptx":
        from pptx import Presentation
        from pptx.enum.shapes import MSO_SHAPE_TYPE

        def walk_shapes(shapes):
            lines = []
            for shape in shapes:
                if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
                    lines.extend(walk_shapes(shape.shapes))
                elif shape.has_table:
                    for row in shape.table.rows:
                        cells = [clean_text(cell.text) for cell in row.cells]
                        if any(cells):
                            lines.append(" | ".join(cells))
                elif shape.has_text_frame:
                    txt = clean_text(shape.text)
                    if txt:
                        lines.append(txt)
            return lines

        prs = Presentation(io.BytesIO(raw))
        for s_idx, slide in enumerate(prs.slides, 1):
            lines = walk_shapes(slide.shapes)
            if lines:
                add(f"Slide {s_idx}", "\n".join(lines))
    elif suffix == ".eml":
        from mail_content import mail_parts
        formats = {'.pdf', '.docx', '.xlsx', '.pptx', '.html', '.htm', '.txt', '.md', '.csv', '.tsv', '.eml'}
        stats = {'failed': 0, 'attachments': 0, 'empty': 0}
        def parse_attachment(file_path, payload, _stats):
            for item in extract_bytes(file_path.suffix, payload):
                yield item['location'], item['text']
        return [{'location': location, 'text': text} for location, text in mail_parts(raw, parse_attachment, formats, stats)]
    else:
        raise ValueError(f"Unsupported binary format: {suffix}")

    return sections


def handle_extract(params):
    results = []
    for item in params.get("files", []):
        file_path = Path(item["path"])
        try:
            raw = file_path.read_bytes()
            sections = extract_bytes(file_path.suffix, raw)
            results.append({"path": str(file_path), "ok": True, "sections": sections})
        except Exception as exc:
            results.append({"path": str(file_path), "ok": False, "error": f"{type(exc).__name__}: {exc}"})
    return {"results": results}


def _safe_mail_root(folder, data):
    root = Path(folder).resolve()
    if not root.is_dir() or root == Path(root.anchor) or root == Path.home():
        raise ValueError("mail root")
    return root


def _linked_mail_path(path):
    try:
        return path.is_symlink() or path.stat().st_nlink != 1 or path.resolve(strict=True) != path
    except OSError:
        return True


def handle_coremail_catalog(params):
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from coremail_catalog import discover_catalogs
    data = Path(params.get("data") or ".").resolve()
    bases = [Path(item) for item in params.get("bases", [])]
    catalogs, _handled, warnings = discover_catalogs(
        bases, data, _safe_mail_root, _linked_mail_path)
    return {"catalogs": catalogs, "warnings": warnings}


def handle_coremail_extract(params):
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from coremail_catalog import resolve_scope
    scope = params.get("scope") or {}
    data = Path(params.get("data") or ".").resolve()
    account, _version, label, selected = resolve_scope(scope, data, _safe_mail_root, _linked_mail_path)
    results = []
    for root, file_path in selected:
        try:
            raw = file_path.read_bytes()
            sections = extract_bytes(file_path.suffix, raw)
            try:
                title = str(file_path.relative_to(root))
            except ValueError:
                title = str(file_path)
            results.append({"path": str(file_path), "title": title, "ok": True, "sections": sections})
        except Exception as exc:
            results.append({"path": str(file_path), "title": str(file_path), "ok": False, "error": f"{type(exc).__name__}: {exc}"})
    return {"label": label, "results": results}


def handle_export_docx(params):
    from docx import Document
    from docx.shared import Pt, RGBColor

    title = params.get("title") or "知识库简报"
    question = params.get("question") or ""
    answer = params.get("answer") or ""
    citations = params.get("citations") or []

    doc = Document()
    heading = doc.add_heading(title, level=1)
    for run in heading.runs:
        run.font.color.rgb = RGBColor(0x16, 0x24, 0x3E)

    if question:
        p = doc.add_paragraph()
        r = p.add_run("检索问题：")
        r.bold = True
        p.add_run(question)

    doc.add_heading("核心结论", level=2)
    for line in answer.splitlines():
        text = line.strip()
        if not text:
            continue
        if text.startswith(("- ", "* ", "• ")):
            doc.add_paragraph(text[2:].strip(), style="List Bullet")
        else:
            doc.add_paragraph(text)

    if citations:
        doc.add_heading("参考来源与原文依据", level=2)
        table = doc.add_table(rows=1, cols=4)
        table.style = "Table Grid"
        headers = ["编号", "来源文件", "定位", "原文摘录"]
        for idx, h in enumerate(headers):
            cell = table.rows[0].cells[idx]
            cell.text = h
            for para in cell.paragraphs:
                for run in para.runs:
                    run.bold = True
                    run.font.size = Pt(9.5)
        for idx, cit in enumerate(citations, 1):
            row = table.add_row().cells
            row[0].text = f"[{idx}]"
            row[1].text = str(cit.get("title") or "")
            row[2].text = str(cit.get("location") or "")
            row[3].text = str(cit.get("snippet") or cit.get("text") or "")[:400]

    buf = io.BytesIO()
    doc.save(buf)
    return {"content": base64.b64encode(buf.getvalue()).decode("ascii")}


def handle_export_xlsx(params):
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter

    title = params.get("title") or "知识库台账"
    question = params.get("question") or ""
    answer = params.get("answer") or ""
    citations = params.get("citations") or []
    daily_rows = params.get("dailyRows") or []
    daily_metrics = params.get("dailyMetrics") or []

    wb = Workbook()
    ws_summary = wb.active
    ws_summary.title = "结论摘要"
    header_fill = PatternFill(start_color="E8EEF7", end_color="E8EEF7", fill_type="solid")
    bold_font = Font(bold=True, size=11)

    ws_summary["A1"] = "标题"
    ws_summary["B1"] = title
    ws_summary["A2"] = "问题"
    ws_summary["B2"] = question
    ws_summary["A3"] = "回答"
    ws_summary["B3"] = answer
    for row_idx in (1, 2, 3):
        ws_summary.cell(row=row_idx, column=1).font = bold_font
        ws_summary.cell(row=row_idx, column=1).fill = header_fill
        ws_summary.cell(row=row_idx, column=2).alignment = Alignment(wrap_text=True, vertical="top")
    ws_summary.column_dimensions["A"].width = 14
    ws_summary.column_dimensions["B"].width = 88

    ws_refs = wb.create_sheet("原文溯源")
    headers = ["编号", "资料来源", "文件名", "定位", "原文片段"]
    ws_refs.append(headers)
    for col_idx in range(1, len(headers) + 1):
        cell = ws_refs.cell(row=1, column=col_idx)
        cell.font = bold_font
        cell.fill = header_fill
    for idx, cit in enumerate(citations, 1):
        ws_refs.append([
            f"[{idx}]",
            str(cit.get("sourceName") or ""),
            str(cit.get("title") or ""),
            str(cit.get("location") or ""),
            str(cit.get("text") or cit.get("snippet") or "")[:1200],
        ])
    for row in ws_refs.iter_rows(min_row=2):
        for cell in row:
            cell.alignment = Alignment(wrap_text=True, vertical="top")
    for col, width in (("A", 8), ("B", 20), ("C", 30), ("D", 16), ("E", 72)):
        ws_refs.column_dimensions[col].width = width

    if daily_rows:
        ws_daily = wb.create_sheet("逐日统计", 0)
        headers = ["日期", "来源", *daily_metrics]
        ws_daily.append(headers)
        for cell in ws_daily[1]:
            cell.font = bold_font
            cell.fill = header_fill
        for item in daily_rows:
            ws_daily.append([item.get("day", ""), item.get("title", ""), *[item.get(metric) for metric in daily_metrics]])
        for column, width in (("A", 14), ("B", 36)):
            ws_daily.column_dimensions[column].width = width
        for index in range(3, len(headers) + 1):
            ws_daily.column_dimensions[get_column_letter(index)].width = 14
        ws_daily.freeze_panes = "C2"
        ws_daily.auto_filter.ref = ws_daily.dimensions

    buf = io.BytesIO()
    wb.save(buf)
    return {"content": base64.b64encode(buf.getvalue()).decode("ascii")}


def main():
    # Read the protocol as UTF-8 bytes. Windows text-mode stdin may use the
    # active code page and corrupt Chinese paths before JSON sees them.
    payload = json.loads((sys.stdin.buffer.read() or b"{}").decode("utf-8"))
    op = payload.get("op")
    params = payload.get("params") or {}
    if op == "extract":
        out = handle_extract(params)
    elif op == "coremail_catalog":
        out = handle_coremail_catalog(params)
    elif op == "coremail_extract":
        out = handle_coremail_extract(params)
    elif op == "export_docx":
        out = handle_export_docx(params)
    elif op == "export_xlsx":
        out = handle_export_xlsx(params)
    else:
        raise ValueError(f"Unknown op: {op}")
    # stdout is a byte protocol. Text-mode stdout on Windows may use GBK and
    # fail when extracted content contains characters outside that code page.
    sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode("utf-8"))


if __name__ == "__main__":
    main()
