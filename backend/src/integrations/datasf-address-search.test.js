import { afterEach, expect, it, vi } from "vitest";
import {
  AddressSearchError,
  searchAddresses,
} from "./datasf-address-search.js";

afterEach(() => vi.unstubAllGlobals());

it("queries a sanitized address prefix and normalizes the City address", async () => {
  const row = {
    eas_baseid: "example",
    address: "1 DR CARLTON B GOODLETT PL",
    street_full_street_name: "DR CARLTON B GOODLETT PL",
    zip_code: "94102",
  };
  const request = vi
    .fn()
    .mockImplementation(async () =>
      Response.json([row, row, { address: "1" }]),
    );
  vi.stubGlobal("fetch", request);
  expect(
    await searchAddresses("1 Dr Carlton B Goodlett Place, San Francisco"),
  ).toEqual([
    {
      id: "example",
      label: "1 DR CARLTON B GOODLETT PL, San Francisco, CA 94102",
      addressParts: {
        streetNumber: "1",
        streetAddress: "DR CARLTON B GOODLETT PL",
        secondLine: "",
        city: "San Francisco",
        state: "CA",
        zip: "94102",
      },
    },
  ]);
  const url = /** @type {URL} */ (request.mock.calls[0][0]);
  expect(url.searchParams.get("$where")).toBe(
    "address like '1 DR CARLTON B GOODLETT PL%'",
  );
  await searchAddresses("100 O’Farrell_%");
  const punctuated = /** @type {URL} */ (request.mock.calls[1][0]);
  expect(punctuated.searchParams.get("$where")).toBe(
    "address like '100 OFARRELL%'",
  );
});

it("reports upstream failures and skips empty lookups", async () => {
  const request = vi
    .fn()
    .mockResolvedValue(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", request);
  expect(await searchAddresses("1")).toEqual([]);
  expect(request).not.toHaveBeenCalled();
  await expect(searchAddresses("100 Main")).rejects.toBeInstanceOf(
    AddressSearchError,
  );
});
