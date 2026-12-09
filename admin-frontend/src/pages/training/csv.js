// RFC-style comma-separated records, including quoted commas and newlines.
export function parseCSV(input) {
  const text = input.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [],
    value = "",
    state = "start";
  const field = () => {
    row.push(value);
    value = "";
    state = "start";
    if (row.length > 256) throw new Error("The roster exceeds 256 columns.");
  };
  const record = () => {
    field();
    rows.push(row);
    row = [];
    if (rows.length > 10000)
      throw new Error("The roster exceeds 10,000 spreadsheet rows.");
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (state === "quoted") {
      if (c === '"') {
        if (text[i + 1] === '"') {
          value += '"';
          i++;
        } else state = "closed";
      } else value += c;
      continue;
    }
    if (c === ",") {
      field();
      continue;
    }
    if (c === "\r" || c === "\n") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      record();
      continue;
    }
    if (state === "closed")
      throw new Error("Invalid CSV: unexpected text after a closing quote.");
    if (c === '"') {
      if (state !== "start")
        throw new Error("Invalid CSV: quotes inside a field must be escaped.");
      state = "quoted";
    } else {
      value += c;
      state = "plain";
    }
  }
  if (state === "quoted")
    throw new Error("Invalid CSV: a quoted field is not closed.");
  if (state !== "start" || row.length || value) record();
  if (!rows.some((r) => r.some((v) => v.trim())))
    throw new Error("The CSV file is empty.");
  return rows;
}
