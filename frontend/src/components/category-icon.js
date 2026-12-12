import { html } from "../lib/html.js";

// One source for the category-to-icon mapping, read by the capture chip and
// the card heading, so the two can never drift apart.
// Catalog keys keep rubric names localized; aliases cover older analyzer results.
const categories = [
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
 * @param {{canonicalCategory?: string, category?: string, analyzerCategory?: string} | null | undefined} record
 * @returns {string[] | null} [icon, catalogKey, ...aliases]
 */
export function matchCategory(record) {
  for (const value of [
    record?.canonicalCategory,
    record?.category,
    record?.analyzerCategory,
  ]) {
    if (typeof value !== "string") continue;
    const name = value.trim().toLowerCase();
    const match = categories.find(
      ([icon, key, ...aliases]) =>
        name === icon || name === key || aliases.includes(name),
    );
    if (match) return match;
  }
  return null;
}

/**
 * Decorative category artwork used beside capture labels and card titles.
 * @param {string | undefined} icon
 * @param {"analysis-card__category" | "capture-category-icon"} className
 * @returns {string}
 */
export function categoryIconMarkup(icon, className) {
  // Parking has no artwork in this set.
  if (!icon || icon === "parking") return "";
  // Keep the normalized crops distinct from the originals in browser and
  // service worker caches. Bump the directory if the crops change again.
  return html`<span class="${className}" aria-hidden="true"
    ><img
      class="${className}--light"
      src="/category-icons/v2/${icon}-light.png"
      alt="" /><img
      class="${className}--dark"
      src="/category-icons/v2/${icon}-dark.png"
      alt=""
  /></span>`;
}
