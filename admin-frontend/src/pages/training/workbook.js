import { DOMParser, onErrorStopParsing } from "@xmldom/xmldom";
import { parseCSV } from "./csv.js";
// Minimal data-only XLSX support. No macros, formula evaluation, or remote requests.
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MAX_XML = 24 * 1024 * 1024;
const MAX_ROWS = 10000;
function xml(text) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text))
    throw new Error("This workbook contains unsupported XML declarations.");
  try {
    return new DOMParser({ onError: onErrorStopParsing }).parseFromString(
      text,
      "application/xml",
    );
  } catch {
    throw new Error("The spreadsheet contains unreadable XML.");
  }
}
const elements = (root, name) => [...root.getElementsByTagNameNS("*", name)];
function columnNumber(ref) {
  let n = 0;
  for (const ch of ref.match(/^[A-Z]+/i)?.[0] || "")
    n = n * 26 + ch.toUpperCase().charCodeAt(0) - 64;
  return n - 1;
}
function columnName(n) {
  let result = "";
  for (n++; n; n = Math.floor((n - 1) / 26))
    result = String.fromCharCode(65 + ((n - 1) % 26)) + result;
  return result;
}
function parseSheet(text, strings) {
  const sheet = xml(text),
    result = [];
  let nextRow = 0;
  for (const row of elements(sheet, "row")) {
    const ref = row.getAttribute("r");
    const index = row.hasAttribute("r") ? Number(ref) - 1 : nextRow;
    if ((row.hasAttribute("r") && !/^\d+$/.test(ref)) || index < nextRow)
      throw new Error("The worksheet contains an invalid row reference.");
    if (index >= MAX_ROWS)
      throw new Error("The roster exceeds 10,000 spreadsheet rows.");
    nextRow = index + 1;
    const values = [];
    let nextColumn = 0;
    for (const cell of elements(row, "c")) {
      const address = cell.getAttribute("r");
      const hasAddress = cell.hasAttribute("r");
      if (hasAddress && !/^[A-Z]+[1-9]\d*$/i.test(address))
        throw new Error("The worksheet contains an invalid cell reference.");
      const col = hasAddress ? columnNumber(address) : nextColumn;
      if (
        col < nextColumn ||
        (hasAddress && Number(address.match(/\d+$/)?.[0]) !== index + 1)
      )
        throw new Error("The worksheet contains an invalid cell reference.");
      if (col > 255) throw new Error("The roster exceeds 256 columns.");
      nextColumn = col + 1;
      const type = cell.getAttribute("t");
      const raw = elements(cell, "v")[0]?.textContent || "";
      values[col] =
        type === "s"
          ? strings[Number(raw)] || ""
          : type === "inlineStr"
            ? elements(cell, "t")
                .map((t) => t.textContent)
                .join("")
            : raw;
    }
    result[index] = values;
  }
  return Array.from(result, (row) => row || []);
}
export async function unzip(buffer) {
  const bytes = new Uint8Array(buffer),
    view = new DataView(buffer);
  if (bytes.length < 22 || bytes.length > 20 * 1024 * 1024)
    throw new Error("Choose an XLSX workbook smaller than 20 MB.");
  let end = bytes.length - 22;
  for (; end >= Math.max(0, bytes.length - 65557); end--)
    if (view.getUint32(end, true) === 0x06054b50) break;
  if (end < 0 || view.getUint32(end, true) !== 0x06054b50)
    throw new Error("This is not a supported XLSX file.");
  const count = view.getUint16(end + 10, true);
  if (count > 1000 || view.getUint16(end + 4, true) !== 0)
    throw new Error("This workbook archive is too complex.");
  let at = view.getUint32(end + 16, true),
    total = 0;
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50)
      throw new Error("The workbook archive is damaged.");
    const flags = view.getUint16(at + 8, true),
      method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true),
      size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true),
      extra = view.getUint16(at + 30, true),
      comment = view.getUint16(at + 32, true);
    const offset = view.getUint32(at + 42, true);
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extra + comment;
    if (!name.endsWith(".xml") && !name.endsWith(".rels")) continue;
    total += size;
    if (flags & 1 || size > MAX_XML || total > MAX_XML)
      throw new Error(
        "Encrypted or oversized workbook content is unsupported.",
      );
    if (
      offset + 30 > bytes.length ||
      view.getUint32(offset, true) !== 0x04034b50
    )
      throw new Error("The workbook archive is damaged.");
    const start =
      offset +
      30 +
      view.getUint16(offset + 26, true) +
      view.getUint16(offset + 28, true);
    if (start + compressed > bytes.length)
      throw new Error("The workbook archive is incomplete.");
    let content = bytes.subarray(start, start + compressed);
    if (method === 8) {
      let stream;
      try {
        stream = new Blob([content])
          .stream()
          .pipeThrough(new DecompressionStream("deflate-raw"));
      } catch {
        throw new Error(
          "Use a current Chrome, Edge, Firefox, or Safari browser to read XLSX files.",
        );
      }
      const reader = stream.getReader(),
        chunks = [];
      let actual = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        actual += value.length;
        if (actual > size || actual > MAX_XML) {
          await reader.cancel();
          throw new Error("The workbook expands beyond its declared size.");
        }
        chunks.push(value);
      }
      content = new Uint8Array(actual);
      let cursor = 0;
      for (const chunk of chunks) {
        content.set(chunk, cursor);
        cursor += chunk.length;
      }
    } else if (method !== 0)
      throw new Error("This workbook uses unsupported compression.");
    if (content.length !== size)
      throw new Error("The workbook archive is damaged.");
    files.set(name, decoder.decode(content));
  }
  return files;
}
export async function readWorkbook(file, sheetName = "Clean import") {
  if (/\.csv$/i.test(file.name || "")) {
    if (file.size > 20 * 1024 * 1024)
      throw new Error("Choose a CSV smaller than 20 MB.");
    const bytes = await file.arrayBuffer();
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("Save the CSV using UTF-8 encoding and try again.");
    }
    return { name: sheetName, rows: parseCSV(text) };
  }
  const files = await unzip(await file.arrayBuffer());
  if (!files.has("xl/workbook.xml") || !files.has("xl/_rels/workbook.xml.rels"))
    throw new Error("Choose an Excel .xlsx workbook.");
  const strings = files.has("xl/sharedStrings.xml")
    ? elements(xml(files.get("xl/sharedStrings.xml")), "si").map((si) =>
        elements(si, "t")
          .map((t) => t.textContent)
          .join(""),
      )
    : [];
  const relationships = new Map(
    elements(xml(files.get("xl/_rels/workbook.xml.rels")), "Relationship")
      .filter((r) => r.getAttribute("TargetMode") !== "External")
      .map((r) => [r.getAttribute("Id"), r.getAttribute("Target")]),
  );
  const sheets = elements(xml(files.get("xl/workbook.xml")), "sheet");
  const selected = sheets.find(
    (s) => s.getAttribute("name").toLowerCase() === sheetName.toLowerCase(),
  );
  if (!selected) throw new Error("training_missing_sheet");
  const target = relationships.get(
    selected.getAttributeNS(
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
      "id",
    ),
  );
  if (!target) throw new Error("The worksheet could not be found.");
  const path = new URL(
    target,
    "https://workbook.invalid/xl/workbook.xml",
  ).pathname.slice(1);
  if (!files.has(path)) throw new Error("The worksheet data is missing.");
  return {
    name: selected.getAttribute("name"),
    rows: parseSheet(files.get(path), strings),
  };
}
const escapeXML = (value) =>
  String(value ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
// Uncompressed ZIP keeps export small, dependency-free, and readable by Excel.
export function zip(entries) {
  const parts = [],
    directory = [];
  let offset = 0,
    directorySize = 0;
  for (const [filename, text] of entries) {
    const name = encoder.encode(filename),
      data = encoder.encode(text),
      crc = crc32(data);
    const local = new Uint8Array(30 + name.length),
      l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true);
    l.setUint16(4, 20, true);
    l.setUint16(6, 0x800, true);
    l.setUint32(14, crc, true);
    l.setUint32(18, data.length, true);
    l.setUint32(22, data.length, true);
    l.setUint16(26, name.length, true);
    local.set(name, 30);
    const central = new Uint8Array(46 + name.length),
      c = new DataView(central.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, 0x800, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, data.length, true);
    c.setUint32(24, data.length, true);
    c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true);
    central.set(name, 46);
    parts.push(local, data);
    directory.push(central);
    offset += local.length + data.length;
    directorySize += central.length;
  }
  const end = new Uint8Array(22),
    e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, entries.length, true);
  e.setUint16(10, entries.length, true);
  e.setUint32(12, directorySize, true);
  e.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}
export function writeWorkbook(sheets) {
  const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const entries = [
    [
      "[Content_Types].xml",
      `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`,
    ],
    [
      "_rels/.rels",
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    ],
    [
      "xl/workbook.xml",
      `<workbook xmlns="${ns}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${escapeXML(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
    ],
  ];
  sheets.forEach((sheet, i) =>
    entries.push([
      `xl/worksheets/sheet${i + 1}.xml`,
      `<worksheet xmlns="${ns}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="${sheet.headerRows || 1}" topLeftCell="A${(sheet.headerRows || 1) + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="40" width="24" customWidth="1"/></cols><sheetData>${sheet.rows.map((row, r) => `<row r="${r + 1}">${row.map((v, c) => `<c r="${columnName(c)}${r + 1}" t="inlineStr"><is><t xml:space="preserve">${escapeXML(v)}</t></is></c>`).join("")}</row>`).join("")}</sheetData>${sheet.rows.length ? `<autoFilter ref="A${sheet.headerRows || 1}:${columnName(sheet.rows[(sheet.headerRows || 1) - 1].length - 1)}${sheet.rows.length}"/>` : ""}</worksheet>`,
    ]),
  );
  return zip(entries);
}
