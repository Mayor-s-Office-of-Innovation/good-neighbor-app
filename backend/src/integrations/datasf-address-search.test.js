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

it("keeps address suffixes and apartment text and supports numbered street names", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json([
        {
          eas_baseid: "example",
          address: "1287 A 35TH AVE",
          street_full_street_name: "35TH AVE",
          zip_code: "94122",
        },
      ]),
    )
    .mockResolvedValueOnce(Response.json([]));
  vi.stubGlobal("fetch", request);
  expect(await searchAddresses("1287 A 35th Avenue, Apt 2B")).toMatchObject([
    {
      label: "1287 A 35TH AVE, Apt 2B, San Francisco, CA 94122",
      addressParts: {
        streetNumber: "1287",
        streetAddress: "A 35TH AVE",
        secondLine: "Apt 2B",
      },
    },
  ]);
  expect(request.mock.calls[0][0].searchParams.get("$where")).toBe(
    "address like '1287 A 35TH AVE%'",
  );
  await searchAddresses("35th Ave");
  expect(request.mock.calls[1][0].searchParams.get("$where")).toBe(
    "street_full_street_name like '35TH AVE%'",
  );
});
