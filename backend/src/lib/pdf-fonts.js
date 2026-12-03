import fontkit from "@pdf-lib/fontkit";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

/** @typedef {import("pdf-lib").PDFDocument} PDFDocument */

const require = createRequire(import.meta.url);
const FONT_SUBSETS = [
  "latin",
  "latin-ext",
  "vietnamese",
  "greek",
  "greek-ext",
  "cyrillic",
  "cyrillic-ext",
];

const cjkCharacter = /[\p{Script=Han}\u3000-\u303f\uff01-\uff60]/u;

/** @param {PDFDocument} document @param {string[]} [documentText] */
export async function embedFonts(document, documentText = []) {
  document.registerFontkit(fontkit);
  /** @type {Record<string, {regular: import("pdf-lib").PDFFont, bold: import("pdf-lib").PDFFont}>} */
  const fonts = {};
  await Promise.all(
    FONT_SUBSETS.map(async (subset) => {
      const [regular, bold] = await Promise.all(
        [400, 700].map(async (weight) => {
          const path = require.resolve(
            `@fontsource/noto-sans/files/noto-sans-${subset}-${weight}-normal.woff`,
          );
          return document.embedFont(await readFile(path), { subset: true });
        }),
      );
      fonts[subset] = { regular, bold };
    }),
  );
  if (documentText.some((value) => cjkCharacter.test(value))) {
    const [regular, bold] = await Promise.all(
      ["400Regular", "700Bold"].map(async (weight) => {
        const path = require.resolve(
          `@expo-google-fonts/noto-sans-tc/${weight}/NotoSansTC_${weight}.ttf`,
        );
        // Subsetting these font files drops some composite outlines in PDF viewers.
        return document.embedFont(await readFile(path));
      }),
    );
    fonts.traditionalChinese = { regular, bold };
  }
  return fonts;
}

/**
 * @param {import("pdf-lib").PDFPage} page
 * @param {string} value
 * @param {number} x
 * @param {number} y
 * @param {number} size
 * @param {Awaited<ReturnType<typeof embedFonts>>} fonts
 * @param {boolean} bold
 */
export function drawUnicodeText(page, value, x, y, size, fonts, bold) {
  let cursor = x;
  for (const run of fontRuns(value, Boolean(fonts.traditionalChinese))) {
    const font = fonts[run.subset][bold ? "bold" : "regular"];
    page.drawText(run.text, { x: cursor, y, size, font });
    cursor += font.widthOfTextAtSize(run.text, size);
  }
}

/** @param {string} value @param {boolean} hasCjkFallback */
function fontRuns(value, hasCjkFallback) {
  /** @type {{subset: string, text: string}[]} */
  const runs = [];
  for (const character of value.normalize("NFC")) {
    const subset =
      hasCjkFallback && cjkCharacter.test(character)
        ? "traditionalChinese"
        : fontSubset(character.codePointAt(0) ?? 0);
    const previous = runs.at(-1);
    if (previous?.subset === subset) previous.text += character;
    else runs.push({ subset, text: character });
  }
  return runs;
}

/** @param {number} codePoint */
function fontSubset(codePoint) {
  if (codePoint >= 0x1f00 && codePoint <= 0x1fff) return "greek-ext";
  if (codePoint >= 0x0370 && codePoint <= 0x03ff) return "greek";
  if (
    (codePoint >= 0x0460 && codePoint <= 0x052f) ||
    (codePoint >= 0x2de0 && codePoint <= 0x2dff) ||
    (codePoint >= 0xa640 && codePoint <= 0xa69f)
  ) {
    return "cyrillic-ext";
  }
  if (codePoint >= 0x0400 && codePoint <= 0x045f) return "cyrillic";
  if (
    (codePoint >= 0x1ea0 && codePoint <= 0x1ef9) ||
    [
      0x0102, 0x0103, 0x0110, 0x0111, 0x0128, 0x0129, 0x0168, 0x0169, 0x01a0,
      0x01a1, 0x01af, 0x01b0,
    ].includes(codePoint)
  ) {
    return "vietnamese";
  }
  // The Latin font subset includes general punctuation, including em dashes.
  if (codePoint >= 0x2000 && codePoint <= 0x206f) return "latin";
  if (codePoint > 0x00ff) return "latin-ext";
  return "latin";
}

/** @param {string} value @param {number} size @param {Awaited<ReturnType<typeof embedFonts>>} fonts @param {boolean} bold */
export function unicodeTextWidth(value, size, fonts, bold) {
  return fontRuns(value, Boolean(fonts.traditionalChinese)).reduce(
    (width, run) =>
      width +
      fonts[run.subset][bold ? "bold" : "regular"].widthOfTextAtSize(
        run.text,
        size,
      ),
    0,
  );
}
