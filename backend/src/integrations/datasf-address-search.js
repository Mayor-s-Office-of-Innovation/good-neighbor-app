const ENDPOINT = "https://data.sf.gov/resource/3mea-di5p.json";
const SUFFIXES = new Map([
  ["STREET", "ST"],
  ["AVENUE", "AVE"],
  ["BOULEVARD", "BLVD"],
  ["PLACE", "PL"],
  ["ROAD", "RD"],
  ["DRIVE", "DR"],
  ["COURT", "CT"],
  ["LANE", "LN"],
  ["WAY", "WAY"],
  ["TERRACE", "TER"],
]);

export class AddressSearchError extends Error {
  constructor() {
    super("address_search_unavailable");
  }
}

/** @param {string} input */
export async function searchAddresses(input) {
  const normalized = input
    .split(",")[0]
    .toUpperCase()
    .replace(/[.’']/g, "")
    .replace(/[^A-Z0-9 ]/g, " ")
    .trim()
    .replace(/ +/g, " ");
  if (normalized.length < 3) return [];
  const words = normalized.split(" ");
  const last = words.at(-1) ?? "";
  if (SUFFIXES.has(last)) words[words.length - 1] = SUFFIXES.get(last) ?? last;
  const prefix = words.join(" ");
  // Prefix uses only ASCII letters, digits and spaces. SoQL syntax and
  // wildcard characters come exclusively from this fixed query.
  const url = new URL(ENDPOINT);
  url.searchParams.set(
    "$select",
    "eas_baseid,address,street_full_street_name,zip_code",
  );
  url.searchParams.set("$where", `address like '${prefix}%'`);
  url.searchParams.set("$order", "address,eas_baseid");
  url.searchParams.set("$limit", "10");

  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2500) });
    if (!response.ok) throw new AddressSearchError();
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new AddressSearchError();
    const matches = new Map();
    for (const row of rows) {
      const streetNumber = String(row?.address ?? "").match(
        /^\d+[A-Z]?\b/,
      )?.[0];
      const streetAddress = String(row?.street_full_street_name ?? "").trim();
      const zip = String(row?.zip_code ?? "").trim();
      if (!streetNumber || !streetAddress || !/^\d{5}$/.test(zip)) continue;
      const label = `${streetNumber} ${streetAddress}, San Francisco, CA ${zip}`;
      if (!matches.has(label))
        matches.set(label, {
          id: String(row.eas_baseid ?? label),
          label,
          addressParts: {
            streetNumber,
            streetAddress,
            secondLine: "",
            city: "San Francisco",
            state: "CA",
            zip,
          },
        });
    }
    return [...matches.values()].slice(0, 5);
  } catch {
    throw new AddressSearchError();
  }
}
