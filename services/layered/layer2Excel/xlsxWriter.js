'use strict';
/**
 * Penulis .xlsx minimal tanpa dependensi (OOXML + ZIP dengan zlib bawaan Node).
 * Mendukung: angka, teks (inline string), rumus, rumus bersama (shared formula) untuk blok baris besar, gaya (font/isi/
 * format angka/border/perataan), lebar kolom, freeze pane, merge, data validation (list/whole), conditional formatting
 * teks sama dengan, defined name, dan fullCalcOnLoad (Excel menghitung semua rumus saat file dibuka).
 */
const zlib = require('zlib');

// ── ZIP ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function zip(files) {
  const parts = [], central = []; let offset = 0;
  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const comp = zlib.deflateRawSync(raw, { level: 6 });
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(0, 10);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    parts.push(lh, nameBuf, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(0, 12);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36); ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(0, 20);
  return Buffer.concat([...parts, cd, end]);
}

// ── util ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
function colName(c) { let s = ''; while (c > 0) { const m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = Math.floor((c - 1) / 26); } return s; }
const ref = (r, c) => `${colName(c)}${r}`;
/** false bila rumus memuat rujukan sheet lain ("!") atau konstanta array ("{") di luar teks berkutip — lihat Sheet.block. */
const shareable = (f) => !/[!{]/.test(f.replace(/"[^"]*"/g, ''));
const EXCEL_EPOCH = Date.UTC(1899, 11, 30);
const dateSerial = (d) => (d.getTime() - EXCEL_EPOCH) / 864e5;

// ── gaya ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
class Styles {
  constructor() {
    this.fonts = ['<font><sz val="10"/><name val="Arial"/></font>']; this.fontKey = new Map([['', 0]]);
    this.fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>']; this.fillKey = new Map([['', 0]]);
    this.borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>', '<border><left style="thin"><color rgb="FFBFBFBF"/></left><right style="thin"><color rgb="FFBFBFBF"/></right><top style="thin"><color rgb="FFBFBFBF"/></top><bottom style="thin"><color rgb="FFBFBFBF"/></bottom><diagonal/></border>'];
    this.numFmts = []; this.numFmtKey = new Map();
    this.xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>']; this.xfKey = new Map([['{}', 0]]);
    this.dxfs = [];
  }
  font({ b, i, color, sz = 10 } = {}) {
    const k = `${b ? 1 : 0}|${i ? 1 : 0}|${color || ''}|${sz}`;
    if (!this.fontKey.has(k)) { this.fontKey.set(k, this.fonts.length); this.fonts.push(`<font>${b ? '<b/>' : ''}${i ? '<i/>' : ''}<sz val="${sz}"/>${color ? `<color rgb="FF${color}"/>` : ''}<name val="Arial"/></font>`); }
    return this.fontKey.get(k);
  }
  fill(rgb) {
    if (!rgb) return 0;
    if (!this.fillKey.has(rgb)) { this.fillKey.set(rgb, this.fills.length); this.fills.push(`<fill><patternFill patternType="solid"><fgColor rgb="FF${rgb}"/><bgColor indexed="64"/></patternFill></fill>`); }
    return this.fillKey.get(rgb);
  }
  numFmt(code) {
    if (!code) return 0;
    const builtin = { '0': 1, '0.00': 2, '#,##0': 3, '#,##0.00': 4, '0%': 9, '0.00%': 10 };
    if (builtin[code]) return builtin[code];
    if (!this.numFmtKey.has(code)) { const id = 164 + this.numFmts.length; this.numFmtKey.set(code, id); this.numFmts.push(`<numFmt numFmtId="${id}" formatCode="${esc(code)}"/>`); }
    return this.numFmtKey.get(code);
  }
  /** s = { b, i, color, sz, fill, fmt, border, wrap, h, v } → indeks xf */
  xf(s = {}) {
    const k = JSON.stringify(s);
    if (this.xfKey.has(k)) return this.xfKey.get(k);
    const fontId = this.font(s), fillId = this.fill(s.fill), numFmtId = this.numFmt(s.fmt), borderId = s.border ? 1 : 0;
    const align = s.wrap || s.h || s.v ? `<alignment${s.h ? ` horizontal="${s.h}"` : ''}${s.v ? ` vertical="${s.v}"` : ''}${s.wrap ? ' wrapText="1"' : ''}/>` : '';
    const x = `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"${numFmtId ? ' applyNumberFormat="1"' : ''}${fontId ? ' applyFont="1"' : ''}${fillId ? ' applyFill="1"' : ''}${borderId ? ' applyBorder="1"' : ''}${align ? ' applyAlignment="1">' + align + '</xf>' : '/>'}`;
    this.xfKey.set(k, this.xfs.length); this.xfs.push(x);
    return this.xfs.length - 1;
  }
  dxf(fillRgb) { this.dxfs.push(`<dxf><fill><patternFill><bgColor rgb="FF${fillRgb}"/></patternFill></fill></dxf>`); return this.dxfs.length - 1; }
  xml() {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
      + (this.numFmts.length ? `<numFmts count="${this.numFmts.length}">${this.numFmts.join('')}</numFmts>` : '')
      + `<fonts count="${this.fonts.length}">${this.fonts.join('')}</fonts><fills count="${this.fills.length}">${this.fills.join('')}</fills>`
      + `<borders count="${this.borders.length}">${this.borders.join('')}</borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`
      + `<cellXfs count="${this.xfs.length}">${this.xfs.join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>`
      + `<dxfs count="${this.dxfs.length}">${this.dxfs.join('')}</dxfs></styleSheet>`;
  }
}

// ── sheet ────────────────────────────────────────────────────────────────────────────────────────────────────────────
class Sheet {
  constructor(wb, name) { this.wb = wb; this.name = name; this.rows = new Map(); this.blocks = []; this.cols = new Map(); this.heights = new Map(); this.merges = []; this.validations = []; this.cond = []; this.freezeAt = null; this.zoom = 90; }
  /** v: angka | teks | Date | { f: 'rumus tanpa =' } ; style: objek gaya */
  set(r, c, v, style) {
    if (!this.rows.has(r)) this.rows.set(r, new Map());
    this.rows.get(r).set(c, { v, s: style ? this.wb.styles.xf(style) : 0 });
    return this;
  }
  width(c, w) { this.cols.set(c, w); return this; }
  height(r, h) { this.heights.set(r, h); return this; }
  merge(a) { this.merges.push(a); return this; }
  freeze(r, c) { this.freezeAt = [r, c]; return this; }
  validation(sqref, type, formula1, formula2) { this.validations.push({ sqref, type, formula1, formula2 }); return this; }
  condEquals(sqref, text, dxfId) { this.cond.push({ sqref, text, dxfId }); return this; }
  /**
   * Blok baris r1..r2 dengan rumus bersama per kolom. cols: [{ c, f: (r) => rumus di baris r1 (tanpa =), style }].
   * Rumus harus relatif (bergeser per baris) — Excel/LibreOffice menurunkan baris lain dari baris pertama.
   * Dua jenis rumus TIDAK boleh shared karena merusak heap Excel (0xc0000374): rujukan sheet lain (Sheet!A1) membuat
   * Excel crash saat file dibuka, dan konstanta array ({1,2}) membuatnya crash saat file ditutup. Kolom seperti itu
   * ditulis sebagai rumus biasa di setiap baris.
   */
  block(r1, r2, cols) { this.blocks.push({ r1, r2, cols: cols.map((x) => ({ ...x, s: x.style ? this.wb.styles.xf(x.style) : 0, si: shareable(x.f(r1)) ? this.wb.nextSi++ : null })) }); return this; }

  cellXml(r, c, cell) {
    const a = ref(r, c), s = cell.s ? ` s="${cell.s}"` : '';
    let v = cell.v;
    if (v == null || v === '') return cell.s ? `<c r="${a}"${s}/>` : '';
    if (v instanceof Date) v = dateSerial(v);
    if (typeof v === 'number') return Number.isFinite(v) ? `<c r="${a}"${s}><v>${v}</v></c>` : '';
    if (typeof v === 'boolean') return `<c r="${a}"${s} t="b"><v>${v ? 1 : 0}</v></c>`;
    // { f, v }: v = nilai cache yang tampil sebelum Excel menghitung ulang (mis. Protected View file unduhan)
    if (typeof v === 'object' && v.f != null) {
      const c = v.v;
      if (typeof c === 'number' && Number.isFinite(c)) return `<c r="${a}"${s}><f>${esc(v.f)}</f><v>${c}</v></c>`;
      if (typeof c === 'string' && c !== '') return `<c r="${a}"${s} t="str"><f>${esc(v.f)}</f><v>${esc(c)}</v></c>`;
      return `<c r="${a}"${s}><f>${esc(v.f)}</f></c>`;
    }
    return `<c r="${a}"${s} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
  }
  rowXml(r, cells) {
    const h = this.heights.get(r);
    return `<row r="${r}"${h ? ` ht="${h}" customHeight="1"` : ''}>${cells}</row>`;
  }
  xml() {
    const out = [];
    out.push('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">');
    let pane = '';
    if (this.freezeAt) {
      const [r, c] = this.freezeAt; const ys = r - 1, xs = c - 1;
      const activePane = ys && xs ? 'bottomRight' : ys ? 'bottomLeft' : 'topRight';
      pane = `<pane${xs ? ` xSplit="${xs}"` : ''}${ys ? ` ySplit="${ys}"` : ''} topLeftCell="${ref(r, c)}" activePane="${activePane}" state="frozen"/><selection pane="${activePane}"/>`;
    }
    out.push(`<sheetViews><sheetView workbookViewId="0" zoomScale="${this.zoom}"${this.wb.sheets[0] === this ? ' tabSelected="1"' : ''}>${pane}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="13"/>`);
    if (this.cols.size) out.push(`<cols>${[...this.cols.entries()].sort((a, b) => a[0] - b[0]).map(([c, w]) => `<col min="${c}" max="${c}" width="${w}" customWidth="1"/>`).join('')}</cols>`);
    out.push('<sheetData>');
    const blockRows = new Map(); // baris → blok
    for (const b of this.blocks) for (let r = b.r1; r <= b.r2; r++) blockRows.set(r, b);
    const allRows = [...new Set([...this.rows.keys(), ...blockRows.keys()])].sort((a, b) => a - b);
    for (const r of allRows) {
      const cells = new Map();
      const b = blockRows.get(r);
      if (b) for (const col of b.cols) {
        const a = ref(r, col.c), s = col.s ? ` s="${col.s}"` : '';
        cells.set(col.c, col.si == null ? `<c r="${a}"${s}><f>${esc(col.f(r))}</f></c>` : r === b.r1 ? `<c r="${a}"${s}><f t="shared" ref="${ref(b.r1, col.c)}:${ref(b.r2, col.c)}" si="${col.si}">${esc(col.f(r))}</f></c>` : `<c r="${a}"${s}><f t="shared" si="${col.si}"/></c>`);
      }
      const reg = this.rows.get(r);
      if (reg) for (const [c, cell] of reg) { const x = this.cellXml(r, c, cell); if (x) cells.set(c, x); }
      out.push(this.rowXml(r, [...cells.entries()].sort((a, b2) => a[0] - b2[0]).map((e) => e[1]).join('')));
    }
    out.push('</sheetData>');
    if (this.merges.length) out.push(`<mergeCells count="${this.merges.length}">${this.merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`);
    let prio = 1;
    for (const cf of this.cond) out.push(`<conditionalFormatting sqref="${cf.sqref}"><cfRule type="cellIs" dxfId="${cf.dxfId}" priority="${prio++}" operator="equal"><formula>"${esc(cf.text)}"</formula></cfRule></conditionalFormatting>`);
    if (this.validations.length) {
      out.push(`<dataValidations count="${this.validations.length}">${this.validations.map((d) => `<dataValidation type="${d.type}"${d.type === 'whole' ? ' operator="between"' : ''} allowBlank="1" showErrorMessage="1" sqref="${d.sqref}"><formula1>${esc(d.formula1)}</formula1>${d.formula2 != null ? `<formula2>${esc(d.formula2)}</formula2>` : ''}</dataValidation>`).join('')}</dataValidations>`);
    }
    out.push('<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>');
    return out.join('');
  }
}

class Workbook {
  constructor() { this.sheets = []; this.styles = new Styles(); this.names = []; this.nextSi = 0; }
  sheet(name) { const s = new Sheet(this, name); this.sheets.push(s); return s; }
  name(n, refText) { this.names.push([n, refText]); }
  toBuffer() {
    const files = [];
    const sheetsXml = this.sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('');
    const names = this.names.length ? `<definedNames>${this.names.map(([n, r]) => `<definedName name="${esc(n)}">${esc(r)}</definedName>`).join('')}</definedNames>` : '';
    files.push({ name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${this.sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>` });
    files.push({ name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' });
    files.push({ name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView activeTab="0"/></bookViews><sheets>${sheetsXml}</sheets>${names}<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>` });
    files.push({ name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${this.sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${this.sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` });
    this.sheets.forEach((s, i) => files.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: s.xml() }));
    files.push({ name: 'xl/styles.xml', data: this.styles.xml() });
    return zip(files);
  }
}

module.exports = { Workbook, colName, ref, dateSerial, crc32 };
