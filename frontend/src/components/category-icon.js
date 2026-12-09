import { html } from "../lib/html.js";

// One source for the category-to-icon mapping, read by the capture chip and
// the card heading, so the two can never drift apart.
// Catalog keys keep rubric names localized; aliases cover older analyzer results.
export const categories = [
  ["litter", "litter-b192", "waste & small debris"],
  ["bulky", "bulky-items-c8c9", "bulky items", "large waste"],
  ["feces", "feces-and-urine-1f09", "feces and urine", "feces or urine"],
  ["needles", "needles-d5d8"],
  [
    "encampment",
    "tents-tarps-or-bedding-6368",
    "tents, tarps, or bedding",
    "temporary shelters",
  ],
  ["graffiti", "graffiti-d371"],
  ["fire", "fire-hazard-0363", "fire hazard"],
  [
    "blocked",
    "blocked-doorway-or-sidewalk-6db3",
    "blocked doorway or sidewalk",
    "blocking access",
  ],
  ["drugs", "public-drug-use-9638", "public drug use"],
  [
    "distress",
    "someone-in-distress-0d4e",
    "someone in distress",
    "behavioral health",
  ],
  ["animals", "animals-1780", "aggressive animals", "dangerous animals"],
  ["medical", "medical-emergency-1a14", "medical emergency"],
  [
    "threats",
    "threats-intimidation-or-violence-9166",
    "threats, intimidation, or violence",
    "intimidation, or violence",
    "intimidation or violence",
    "intimidation and violence",
  ],
  ["parking", "illegal-parking-878a", "illegal parking"],
];

/**
 * The category entry a single condition or task record maps to.
 * @param {Record<string, any> | null | undefined} record
 * @returns {string[] | null} [icon, catalogKey, ...aliases]
 */
export function matchCategory(record) {
  const names = [
    record && "canonicalCategory" in record ? record.canonicalCategory : "",
    record?.category,
    record?.analyzerCategory,
  ]
    .filter(Boolean)
    .map((name) => String(name).trim().toLowerCase());
  if (!names.length) return null;
  return (
    categories.find(([icon, , ...aliases]) =>
      names.some((name) => [icon, ...aliases].includes(name)),
    ) || null
  );
}

/**
 * The icon key for a card's subject: the record itself (a task or condition),
 * or an evidence item, whose analysis records are searched in turn.
 * @param {Record<string, any> | null | undefined} source
 * @returns {string}
 */
export function resolveCategoryIcon(source) {
  for (const record of [
    source,
    ...(source?.analysis?.conditions || []),
    ...(source?.analysis?.tasks || []),
  ]) {
    const match = matchCategory(record);
    if (match) return match[0];
  }
  return "";
}

/**
 * The heading icon, first child of the done card's <h3>. Decorative: the
 * title and guidance already carry the category in words.
 * @param {Record<string, any> | null | undefined} source
 * @returns {string}
 */
export function categoryIconMarkup(source) {
  const icon = resolveCategoryIcon(source);
  // `parking` has no artwork on the icon grid yet. Until it is drawn, the
  // card shows no icon rather than a glyph from another family.
  if (!icon || icon === "parking") return "";
  return html`<span class="analysis-card__category" aria-hidden="true"
    ><img
      class="analysis-card__category--light"
      src="/category-icons/${icon}-light.png"
      alt="" /><img
      class="analysis-card__category--dark"
      src="/category-icons/${icon}-dark.png"
      alt=""
  /></span>`;
}

/**
 * A heading that wraps gets the larger icon spanning both lines, with the
 * title block beside it. CSS cannot count lines, so this runs after render.
 * @param {HTMLElement | Document} root
 */
export function fitHeadingIcons(root) {
  for (const heading of root.querySelectorAll(".analysis-card h3")) {
    if (!heading.querySelector(".analysis-card__category")) continue;
    heading.classList.remove("analysis-card__title--tall");
    const lineHeight = parseFloat(getComputedStyle(heading).lineHeight) || 0;
    if (lineHeight && heading.clientHeight >= lineHeight * 1.8)
      heading.classList.add("analysis-card__title--tall");
  }
}
