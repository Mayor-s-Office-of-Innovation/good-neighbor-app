// Reporting entities are an allowlist of complete key shapes. Keep these patterns
// compatible with both JavaScript RegExp and DuckDB regexp_full_match so ingestion
// and reads of older Parquet agree. Unknown children are operational records,
// not additional headers. IDs are opaque: do not require UUIDs for legacy data.

/** @type {Record<string, { pk: string, sk: string }>} */
export const ENTITY_KEY_SHAPES = {
  care_work: { pk: "SITE#[^#]+", sk: "CARE_WORK#[^#]+" },
  complaints: { pk: "SITE#[^#]+", sk: "COMPLAINT#[^#]+" },
  checks: { pk: "SITE#[^#]+", sk: "CHECK#[^#]+" },
  tasks: { pk: "SITE#[^#]+", sk: "TASK#[^#]+" },
  // Submitted condition IDs are stored verbatim, including # and whitespace.
  // Everything after #COND# is the condition ID, not an operational child.
  conditions: { pk: "SITE#[^#]+", sk: "ASSESSMENT#[^#]+#COND#[\\s\\S]+" },
  assessments: { pk: "SITE#[^#]+", sk: "ASSESSMENT#[^#]+" },
  // Pre-photo-roll artifacts include a place ID before their artifact ID.
  artifacts: { pk: "SITE#[^#]+", sk: "CHECK#[^#]+#ART#[^#]+(#[^#]+)?" },
  analyses: { pk: "SITE#[^#]+", sk: "CHECK#[^#]+#ANALYSIS#[^#]+" },
  sites: { pk: "SITE#[^#]+", sk: "#META" },
  providers: { pk: "PROVIDER#[^#]+", sk: "#META" },
  devices: { pk: "SITE#[^#]+", sk: "DEVICE#[^#]+" },
  // Insights needs the update timeline for first response times.
  task_updates: { pk: "SITE#[^#]+", sk: "TASK#[^#]+#UPDATE#[^#]+#[^#]+" },
  // Duplicate sightings and their separations, so one Issue counts once.
  duplicate_links: { pk: "SITE#[^#]+", sk: "DUP_LINK#[^#]+" },
  duplicate_overrides: { pk: "SITE#[^#]+", sk: "DUP_OVERRIDE#[\\s\\S]+" },
  programs: { pk: "PROGRAM#[^#]+", sk: "#META" },
  // Every version of a Site's terms, so Insights owes Checks as its Check reports do.
  compliance_terms: { pk: "SITE#[^#]+", sk: "COMPLIANCE_TERMS#[^#]+#[^#]+" },
};

const matchers = Object.entries(ENTITY_KEY_SHAPES).map(([entity, shape]) => ({
  entity,
  pk: new RegExp(`^(?:${shape.pk})$`),
  sk: new RegExp(`^(?:${shape.sk})$`),
}));

/**
 * Classify a complete primary key; operational children and malformed keys skip.
 * @param {{ pk?: unknown, sk?: unknown }} key
 * @returns {string | null}
 */
export function classifyItem({ pk, sk }) {
  if (typeof pk !== "string" || typeof sk !== "string") return null;
  return (
    matchers.find((shape) => shape.pk.test(pk) && shape.sk.test(sk))?.entity ??
    null
  );
}
