import { PDFDocument } from "pdf-lib";
import { drawUnicodeText, embedFonts } from "../lib/pdf-fonts.js";
import { letterheadArtwork } from "./compliance-letterhead-artwork.js";

/** Use the sender department already snapshotted on the compliance terms.
 * Historical records without a department retain the plain letter layout.
 * @param {Record<string, any>} period
 */
function letterhead(period) {
  const department = String(period.letterInputs?.departmentName || "").trim();
  if (/\bHSH\b|homelessness and supportive housing/i.test(department))
    return letterheadArtwork.hsh;
  if (/\bDPH\b|department of public health/i.test(department))
    return letterheadArtwork.dph;
  return null;
}

const REASONS = {
  1: "Recurring or unresolved Good Neighbor (GN) concerns have been identified at this site.",
  2: "Site is a Permanent Supportive Housing property;",
  3: "Site is a Shelter;",
  4: "Site is a drop-in center characterized by frequent, high-volume visitor traffic (e.g., walk-in access, same-day/no-appointment services, or high daily visit counts), where continuous public-facing conditions make more frequent documentation reasonably necessary.",
  6: "This site is under enhanced monitoring for GNP concerns.",
};

/** English number words for the supported daily check range (1–100).
 * @param {number} count
 */
function checkCountWords(count) {
  const small = [
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
  ];
  if (count < 20) return small[count];
  if (count === 100) return "one hundred";
  const tens = [
    "",
    "",
    "twenty",
    "thirty",
    "forty",
    "fifty",
    "sixty",
    "seventy",
    "eighty",
    "ninety",
  ];
  return (
    tens[Math.floor(count / 10)] + (count % 10 ? `-${small[count % 10]}` : "")
  );
}

/** Shared layout keeps the PDF and browser preview identical.
 * @param {Record<string, any>} period
 */
function letterLayout(period) {
  const input = period.letterInputs || {};
  /** @type {{text: string, x: number, y: number, size: number, bold: boolean}[]} */
  const lines = [];
  const top = letterhead(period) ? 640 : 750;
  const bottom = letterhead(period) ? 100 : 42;
  let y = top;
  /** @param {string} value @param {number} [size] @param {boolean} [bold] */
  const paragraph = (value, size = 9, bold = false) => {
    for (const line of wrap(value, Math.floor(504 / (size * 0.52)))) {
      lines.push({ text: line, x: 54, y, size, bold });
      y -= size + 2;
    }
    y -= 4;
  };
  const count = Number(period.requiredChecksPerDay);
  const cadence =
    Number.isInteger(count) && count >= 1 && count <= 100
      ? `${checkCountWords(count)} (${count})`
      : String(period.requiredChecksPerDay);
  const start = formatDate(period.effectiveStart);
  const end = period.periodEnd ? formatDate(period.periodEnd) : "";
  const managers = [
    input.siteManagerName,
    ...(input.providerManagerNames || []),
  ].filter(Boolean);
  paragraph(formatDate(input.confirmedOn));
  paragraph(`Attn: ${managers.join(", ")}`);
  paragraph(`Re: ${input.siteAddress}`);
  paragraph(
    "Re: Required Documented Perimeter Checks — Good Neighbor Policy",
    10,
    true,
  );
  y -= 11;
  paragraph(`Dear ${input.siteManagerFirstName},`);
  paragraph(
    `This letter is to notify you that, in accordance with the Good Neighbor Policy (GNP), the City has determined that ${input.siteName} at ${input.siteAddress} is required to conduct and document perimeter checks at least ${cadence} ${count === 1 ? "time" : "times"} per day, effective ${start}. ${input.leadProgramName ? `Based on our records, the GNP primary operator for this address is ${input.leadProgramName}. ` : ""}City records reflect ${new Intl.ListFormat("en-US", { style: "long", type: "conjunction" }).format(managers)} ${managers.length > 1 ? "oversee" : "oversees"} GNP compliance for this address.`,
  );
  paragraph(
    `The requirement for ${input.siteAddress} to conduct documented perimeter checks is based on the following threshold criteria:`,
  );
  for (const [reason, label] of Object.entries(REASONS)) {
    paragraph(
      `${(period.reasons || []).includes(reason) ? "[X]" : "[ ]"} ${label}`,
      8.5,
    );
  }
  y -= 11;
  paragraph(
    `Beginning ${start}${end ? ` through ${end}` : ", until further notice"}, your site must:`,
  );
  paragraph(
    `1. Conduct at least ${cadence} perimeter ${count === 1 ? "check" : "checks"} per day covering the immediate area surrounding the site (IASS);`,
  );
  paragraph("2. Document each check in the GN application; and");
  paragraph(
    "3. Continue to follow all other applicable GN required activities.",
  );
  if (period.resume) {
    const count = period.resume.requiredChecksPerDay;
    paragraph(
      `On ${formatDate(period.resume.effectiveStart)}, the previous requirement of ${count} perimeter ${count === 1 ? "check" : "checks"} per day will resume ${period.resume.periodEnd ? "through " + formatDate(period.resume.periodEnd) : "until further notice"}.`,
    );
  }
  y -= 11;
  paragraph(
    "If you have questions about this notice or need support meeting this requirement, please contact me.",
  );
  y -= 11;
  paragraph("Sincerely,");
  y -= 11;
  paragraph(input.programManagerName || "");
  paragraph(input.departmentName || "");
  // Long names/addresses retain all text; scale the entire layout to fit.
  if (y < bottom) {
    const scale = (top - bottom) / (top - y);
    for (const line of lines) {
      line.y = top - (top - line.y) * scale;
      line.size *= scale;
    }
  }
  return lines;
}

/** @param {Record<string, any>} period @returns {Promise<Buffer>} */
export async function generateComplianceLetterPdf(period) {
  const document = await PDFDocument.create();
  const fonts = await embedFonts(document);
  const page = document.addPage([612, 792]);
  const artwork = letterhead(period);
  if (artwork) {
    const [background] = await document.embedPdf(
      Buffer.from(artwork.pdf, "base64"),
      [0],
    );
    page.drawPage(background, { x: 0, y: 0, width: 612, height: 792 });
  }
  for (const line of letterLayout(period)) {
    drawUnicodeText(
      page,
      line.text,
      line.x,
      line.y,
      line.size,
      fonts,
      line.bold,
    );
  }
  return Buffer.from(await document.save());
}

/** @param {Record<string, any>} period @returns {Buffer} */
export function generateComplianceLetterPreviewSvg(period) {
  const elements = ['<rect width="612" height="792" fill="white"/>'];
  const artwork = letterhead(period);
  if (artwork) {
    elements.push(
      `<image x="0" y="0" width="612" height="792" href="data:image/png;base64,${artwork.png}"/>`,
    );
  }
  for (const line of letterLayout(period)) {
    elements.push(
      `<text x="${line.x}" y="${792 - line.y}" font-family="Arial, Helvetica, sans-serif" font-size="${line.size}"${line.bold ? ' font-weight="700"' : ""} fill="#111">${xmlText(line.text)}</text>`,
    );
  }
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 612 792" role="img">${elements.join("")}</svg>`,
  );
}

/** @param {unknown} value */
function xmlText(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** @param {string} value @param {number} limit */
function wrap(value, limit) {
  const words = String(value).split(/\s+/);
  const lines = [];
  let line = "";
  for (const word of words) {
    if (line && `${line} ${word}`.length > limit) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** @param {string} value */
function formatDate(value) {
  if (!value) return "";
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${value}T00:00:00Z`));
}
