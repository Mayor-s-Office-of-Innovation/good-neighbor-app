import { expect, test, vi } from "vitest";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { mountAdmin, waitFor } from "../../../test-support/app-mount.js";
import { $, click, fill, submit } from "../../../test-support/admin-dom.js";
import { readWorkbook, unzip, writeWorkbook, zip } from "./workbook.js";
import "./training-page.js";

const session = {
  id: "c3ec8933-5342-45e1-8d3c-7a8afcadfc74",
  name: "Synthetic workshop",
  date: "2026-12-08",
  revision: 1,
  status: "open",
  groupCount: 1,
  capacity: 5,
};

test.each(["compliance-manager", "compliance-supervisor"])(
  "the %s can open a shared training link inside the admin shell",
  async (role) => {
    await mountAdmin(`/training/${session.id}?view=groups`, {
      role,
      setup: (api) =>
        api.on("GET", /^training\//, ({ search }) => ({
          json: new URLSearchParams(search).has("roster")
            ? { roster: [] }
            : { session, attendees: [], notes: [] },
        })),
    });
    await waitFor(() =>
      document.querySelector("training-page [data-training-summary]"),
    );
    expect($('nav a[href="/training"][aria-current="page"]').textContent).toBe(
      t("training.title"),
    );
    expect($("training-page h1").textContent).toBe(session.name);
    expect($("training-page [data-training-live] h2").textContent).toBe(
      t("training.group", { number: 1 }),
    );
  },
);

test("walk-in searches use existing records and keep the address inside Site creation", async () => {
  const provider = { providerId: "sample-provider", name: "Sample Provider" };
  const program = {
    programId: "sample-program",
    providerId: provider.providerId,
    name: "Sample Program",
  };
  const otherProgram = {
    programId: "other-program",
    providerId: "other-provider",
    name: "Other Program",
  };
  const { api } = await mountAdmin(`/training/${session.id}`, {
    setup: (mock) => {
      mock.on("GET", /^training\/.*\?managers=1$/, () => ({
        json: { managers: [] },
      }));
      mock.on("GET", /^training\/.*\?targets=1$/, () => ({
        json: {
          providers: [provider],
          sites: [
            {
              siteId: "other-site",
              name: "Other Site",
              providerName: "Other Provider",
            },
          ],
        },
      }));
      mock.on("GET", /^training\/[^?]+(?:\?roster=1)?$/, ({ search }) => ({
        json: new URLSearchParams(search).has("roster")
          ? { roster: [] }
          : { session, attendees: [], notes: [] },
      }));
      mock.on("GET", /^programs$/, () => ({
        json: { programs: [program, otherProgram] },
      }));
    },
  });
  await waitFor(() => document.querySelector("[data-action=walkIn]"));
  expect($("[data-walk-in-callout]").hidden).toBe(true);
  await fill('[data-form="search"] wa-input', "sample");
  expect($("[data-walk-in-callout]").hidden).toBe(false);
  await click("[data-action=walkIn]");
  await waitFor(() => document.querySelector("[data-walk-in-record=provider]"));
  const choose = async (field, query) => {
    await fill(`[data-walk-in-record=${field}] wa-input`, query);
    await click(
      `[data-walk-in-record=${field}] :is([data-record-results] li, [data-record-create]) button`,
    );
  };
  expect(
    document.querySelector('[data-form=checkIn] [name="site"]'),
  ).toBeNull();
  expect($("[data-walk-in-record=provider]").hidden).toBe(true);
  expect(
    document.querySelector('[name="role"] [value="Program manager"]'),
  ).toBeNull();
  const role = $('wa-select[name="role"]');
  role.value = "Team member";
  role.dispatchEvent(new Event("change", { bubbles: true }));
  await fill("[data-walk-in-record=provider] wa-input", "Sample Povider");
  expect(
    $("[data-walk-in-record=provider] .btn-training-row").textContent,
  ).toBe(provider.name);
  await click(
    "[data-walk-in-record=provider] [data-record-create] .btn-secondary",
  );
  await submit("training-page dialog[open] form");
  await waitFor(() =>
    document.querySelector('[aria-labelledby="training-record-match-title"]'),
  );
  expect(api.calls("POST", /^providers/)).toHaveLength(0);
  $('[aria-labelledby="training-record-match-title"]').close("0");
  await waitFor(() => !document.querySelector("training-page dialog[open]"));
  await choose("provider", "sample prov");
  await click("[data-walk-in-record=program] [data-record-browse]");
  expect($("[data-walk-in-browse-dialog] li button").textContent).toBe(
    program.name,
  );
  await fill("[data-walk-in-browse-dialog] wa-input", "different");
  expect(
    document.querySelector("[data-walk-in-browse-dialog] li button")
      ?.textContent,
  ).toBe(t("admin.programs.createNew"));
  await fill("[data-walk-in-browse-dialog] wa-input", "Other Program");
  expect(
    document.querySelector("[data-walk-in-browse-dialog] .btn-training-row"),
  ).toBeNull();
  await fill("[data-walk-in-browse-dialog] wa-input", program.name);
  await click("[data-walk-in-browse-dialog] li button");
  await waitFor(() => !document.querySelector("[data-walk-in-browse-dialog]"));
  expect($("[data-walk-in-record=provider] wa-input").value).toBe(
    provider.name,
  );
  expect($("[data-walk-in-record=program] wa-input").value).toBe(program.name);
  await click('[data-training-toggle] [role="switch"]');
  $("[data-training-close-dialog]").close("closed");
  await waitFor(() => document.querySelector("#site-unsaved-dialog[open]"));
  await click('#site-unsaved-dialog button[value="keep"]');
  expect(api.calls("POST", /^training$/)).toHaveLength(0);
  expect($("[data-walk-in-record=program] wa-input").value).toBe(program.name);
  expect($("[data-walk-in-record=siteName] wa-input").required).toBe(true);
  await click("[data-walk-in-record=siteName] [data-record-browse]");
  expect(
    $("[data-walk-in-browse-dialog] .btn-training-row").textContent,
  ).toContain("Other Provider");
  await fill("[data-walk-in-browse-dialog] wa-input", "Other Site");
  expect(
    $("[data-walk-in-browse-dialog] .btn-training-row").textContent,
  ).toContain("Other Provider");
  await click("[data-walk-in-browse-dialog] [data-browse-close]");
  await waitFor(() => !document.querySelector("[data-walk-in-browse-dialog]"));
  const createSite =
    "[data-walk-in-record=siteName] [data-record-create] button";
  const createProgram =
    "[data-walk-in-record=program] [data-record-create] button";
  await fill(
    "[data-walk-in-record=siteName] wa-input",
    "Synthetic Walk-in Site",
  );
  expect(document.querySelector(createSite)).toBeTruthy();
  await fill("[data-walk-in-record=program] wa-input", "Unlisted Program");
  expect(document.querySelector(createSite)).toBeNull();
  expect(document.querySelector(createProgram)).toBeTruthy();
  await fill("[data-walk-in-record=provider] wa-input", "");
  expect(document.querySelector(createProgram)).toBeNull();
  await choose("provider", "sample prov");
  await choose("program", program.name);
  await choose("siteName", "Synthetic Walk-in Site");
  expect($("training-page dialog[open] h2").textContent).toBe(
    t("training.createSite"),
  );
  expect($("training-page dialog [name=site-name]").value).toBe(
    "Synthetic Walk-in Site",
  );
  expect(
    document.querySelector("training-page dialog [data-address-lookup]"),
  ).toBeTruthy();
  expect(api.calls("POST", /^providers/)).toHaveLength(0);
});

test.each(["existing", "new program", "new provider and program"])(
  "creates and selects a walk-in Site with %s parents",
  async (parents) => {
    const provider = { providerId: "v1", name: "Existing Provider" };
    const program = {
      programId: "p1",
      providerId: "v1",
      name: "Existing Program",
    };
    const createProvider = parents === "new provider and program";
    const createProgram = parents !== "existing";
    const currentProvider = createProvider
      ? { providerId: "new-provider", name: "New Provider" }
      : provider;
    const currentProgram = createProgram
      ? {
          programId: "new-program",
          providerId: currentProvider.providerId,
          name: "New Program",
        }
      : program;
    const { api } = await mountAdmin(`/training/${session.id}`, {
      setup: (mock) => {
        mock.on("GET", /^training\/.*\?managers=1$/, () => ({
          json: { managers: [] },
        }));
        mock.on("GET", /^training\/.*\?targets=1$/, () => ({
          json: { providers: [provider], sites: [] },
        }));
        mock.on("GET", /^training\/[^?]+(?:\?roster=1)?$/, ({ search }) => ({
          json: search ? { roster: [] } : { session, attendees: [], notes: [] },
        }));
        mock.on("GET", /^programs$/, () => ({ json: { programs: [program] } }));
        mock.on("POST", /^providers$/, () => ({
          json: { provider: currentProvider },
        }));
        mock.on("POST", /^programs$/, () => ({
          json: { program: currentProgram },
        }));
        mock.on("POST", /^providers\/[^/]+\/sites$/, ({ body }) => ({
          json: {
            site: {
              ...body,
              siteId: "new-site",
              providerId: currentProvider.providerId,
            },
          },
        }));
      },
    });
    await waitFor(() => document.querySelector("[data-action=walkIn]"));
    await fill("[data-form=search] wa-input", "Synthetic");
    await click("[data-action=walkIn]");
    await waitFor(() => document.querySelector("[data-form=checkIn]"));
    await fill('wa-select[name="role"]', "Team member");
    const site = "[data-walk-in-record=siteName]";
    expect($("[data-walk-in-record]").matches(site)).toBe(true);
    await fill(`${site} wa-input`, "New Walk-in Location");
    for (const [field, record, create] of [
      ["provider", currentProvider, createProvider],
      ["program", currentProgram, createProgram],
    ]) {
      const control = `[data-walk-in-record=${field}]`;
      await fill(`${control} wa-input`, record.name);
      if (create) {
        await click(`${control} [data-record-create] button`);
        await submit("training-page dialog[open] form");
        await waitFor(
          () => !document.querySelector("training-page dialog[open]"),
        );
      } else await click(`${control} .btn-training-row`);
    }
    await click(`${site} [data-record-create] button`);
    const dialog = "training-page dialog[open]";
    await fill(`${dialog} [name=site-type]`, "shelter");
    await click(`${dialog} [data-enter-address-manually]`);
    for (const [field, value] of Object.entries({
      "street-address": "200 Example Ave",
      city: "San Francisco",
      state: "CA",
      zip: "94103",
    }))
      await fill(`${dialog} [name=${field}]`, value);
    await submit(`${dialog} form`);
    await waitFor(() => !document.querySelector(dialog));
    expect(
      api.calls(
        "POST",
        new RegExp(`^providers/${currentProvider.providerId}/sites$`),
      )[0].body,
    ).toMatchObject({
      name: "New Walk-in Location",
      leadProgramId: currentProgram.programId,
      siteType: "shelter",
    });
    expect($(`${site} wa-input`).value).toBe("New Walk-in Location");
  },
);

test("a new invitation defaults to the exact Site selected at check-in", async () => {
  const sites = [
    { siteId: "first", name: "Sample Site", providerName: "Sample Provider" },
    {
      siteId: "selected",
      name: "Sample Site",
      providerName: "Sample Provider",
    },
  ];
  const attendee = {
    id: "sample",
    group: 1,
    needsInvite: true,
    originals: [],
    details: [
      {
        firstName: "Sample",
        lastName: "Attendee",
        role: "Team member",
        email: "sample@example.invalid",
        siteId: "selected",
      },
    ],
  };
  const queued = {
    ...attendee,
    id: "queued",
    invitationStatus: "accepted",
    invitedAt: "2026-12-08T20:00:00Z",
  };
  const provider = { providerId: "sample-provider", name: "Sample Provider" };
  const program = {
    programId: "sample-program",
    name: "Sample Program",
    providerId: provider.providerId,
  };
  let saved = false;
  const { api } = await mountAdmin(`/training/${session.id}`, {
    setup: (mock) => {
      mock.on("GET", /^training\/.*\?managers=1$/, () => ({
        json: { managers: [] },
      }));
      mock.on("GET", /^training\/.*\?targets=1$/, () => ({
        json: { providers: [provider], sites },
      }));
      mock.on("GET", /^programs$/, () => ({ json: { programs: [program] } }));
      mock.on("GET", /^training\/[^?]+(?:\?roster=1)?$/, ({ search }) => ({
        json: search
          ? { roster: [] }
          : { session, attendees: saved ? [attendee, queued] : [], notes: [] },
      }));
      mock.on("POST", /^training$/, () => {
        saved = true;
        return { json: { attendee } };
      });
    },
  });
  await waitFor(() => document.querySelector("[data-form=search]"));
  await fill("[data-form=search] wa-input", "Sample");
  await click("[data-action=walkIn]");
  await waitFor(() => document.querySelector("[data-form=checkIn]"));
  await fill('wa-input[name="firstName"]', "Sample");
  await fill('wa-input[name="lastName"]', "Attendee");
  await fill('wa-input[name="email"]', "sample@example.invalid");
  await fill('wa-select[name="role"]', "Team member");
  for (const [field, search, index] of [
    ["provider", provider.name, 1],
    ["program", program.name, 1],
    ["siteName", "Sample Site", 2],
  ]) {
    await fill(`[data-walk-in-record=${field}] wa-input`, search);
    await click(`[data-walk-in-record=${field}] li:nth-child(${index}) button`);
  }
  await submit("[data-form=checkIn]");
  await waitFor(() => document.querySelector("[data-form=invite]"));
  expect(api.calls("POST", /^training$/)).toHaveLength(1);
  expect(new URLSearchParams(location.search).get("invite")).toBe(attendee.id);
  expect($('wa-select[name="siteTarget"]').value).toBe("selected");
  const queuedRow = [
    ...document.querySelectorAll(".training-invitation-row"),
  ].find((row) => row.textContent.includes(t("training.mailAccepted")));
  expect(queuedRow?.querySelectorAll('[aria-hidden="true"]')).toHaveLength(4);
  expect(
    queuedRow?.querySelector('[data-invitation-status="accepted"]')
      ?.textContent,
  ).toBe(t("training.mailAccepted"));
  expect(queuedRow?.querySelector("button")).toBeNull();
  expect(
    document.querySelector('[data-form="invite"] [data-action="cancel"]'),
  ).toBeNull();
  expect($('[data-action="invite"]').getAttribute("aria-expanded")).toBe(
    "true",
  );
  await click('[data-action="invite"]');
  expect(document.querySelector('[data-form="invite"]')).toBeNull();
});

test("invitation review accepts a corrected phone on a legacy Provider Manager invitation", async () => {
  const attendee = {
    id: "sample",
    needsInvite: true,
    invitation: true,
    invitationNeedsPhone: true,
    invitationStatus: "invalid_fields",
    details: [
      {
        firstName: "Sample",
        lastName: "Attendee",
        role: "Provider manager",
        email: "sample@example.invalid",
      },
    ],
  };
  const { api } = await mountAdmin(
    `/training/${session.id}?view=invitations&invite=${attendee.id}`,
    {
      setup: (mock) => {
        mock.on("GET", /^training\/.*\?targets=1$/, () => ({
          json: { providers: [], sites: [] },
        }));
        mock.on("GET", /^training\/[^?]+(?:\?roster=1)?$/, ({ search }) => ({
          json: search
            ? { roster: [] }
            : { session, attendees: [attendee], notes: [] },
        }));
        mock.on("POST", /^training$/, () => ({
          json: { invitationStatus: "accepted" },
        }));
      },
    },
  );
  const phone = 'wa-input[name="invitePhone"]';
  await waitFor(() => document.querySelector(phone));
  await fill(phone, "1234567890");
  await submit('[data-form="invite"]');
  expect(api.calls("POST", /^training$/)).toHaveLength(0);
  expect($(phone).getAttribute("aria-invalid")).toBe("true");
  await fill(phone, "(415) 555-0100");
  await submit('[data-form="invite"]');
  await waitFor(() => api.calls("POST", /^training$/).length === 1);
  expect(api.calls("POST", /^training$/)[0].body).toMatchObject({
    action: "invite",
    attendeeId: attendee.id,
    invitePhone: "(415) 555-0100",
  });
});

test.each([true, false])(
  "prefills an invitation site only when the saved location matches (%s)",
  async (hasMatch) => {
    const details = {
      firstName: "Sample",
      lastName: "Attendee",
      email: "sample@example.invalid",
      role: "Site manager",
      provider: "Sample Outreach Foundation",
      siteName: "100 Example",
      site: "100 Example Street, San Francisco, CA",
    };
    const attendee = { id: "sample", needsInvite: true, details: [details] };
    const sites = [
      { siteId: "other", name: "100 Example Ave", providerName: "SOF" },
      ...(hasMatch
        ? [{ siteId: "matched", name: "100 Example St", providerName: "SOF" }]
        : []),
    ];
    await mountAdmin(`/training/${session.id}?view=invitations&invite=sample`, {
      setup: (mock) => {
        mock.on("GET", /^training\/.*\?targets=1$/, () => ({
          json: { sites, providers: [] },
        }));
        mock.on("GET", /^training\/[^?]+(?:\?roster=1)?$/, ({ search }) => ({
          json: search
            ? { roster: [] }
            : { session, attendees: [attendee], notes: [] },
        }));
      },
    });
    const select = '[name="siteTarget"]';
    await waitFor(() => document.querySelector(select));
    expect($(select).value ?? "").toBe(hasMatch ? "matched" : "");
    expect(
      $('[data-form="invite"]').textContent.includes(
        t("training.inviteSiteUnresolved", { site: details.site }),
      ),
    ).toBe(!hasMatch);
  },
);

test("choosing a Site first fills its Provider and its recorded lead Program", async () => {
  const provider = { providerId: "sample-provider", name: "Sample Provider" };
  const program = {
    programId: "lead-program",
    providerId: "another-provider",
    name: "Lead Program",
  };
  const site = {
    siteId: "sample-site",
    name: "Sample Site",
    providerName: provider.name,
  };
  await mountAdmin(`/training/${session.id}`, {
    setup: (mock) => {
      mock.on("GET", /^training\/.*\?managers=1$/, () => ({
        json: { managers: [] },
      }));
      mock.on("GET", /^training\/.*\?targets=1$/, () => ({
        json: { providers: [provider], sites: [site] },
      }));
      mock.on("GET", /^training\/[^?]+(?:\?roster=1)?$/, ({ search }) => ({
        json: search ? { roster: [] } : { session, attendees: [], notes: [] },
      }));
      mock.on("GET", /^programs$/, () => ({ json: { programs: [program] } }));
      mock.on("GET", /^sites\/sample-site\?view=settings$/, () => ({
        json: {
          items: [
            {
              sk: "#META",
              providerId: provider.providerId,
              leadProgramId: program.programId,
            },
          ],
        },
      }));
    },
  });
  await waitFor(() => document.querySelector("[data-action=walkIn]"));
  expect($("[data-walk-in-callout]").hidden).toBe(true);
  await fill('[data-form="search"] wa-input', "sample");
  expect($("[data-walk-in-callout]").hidden).toBe(false);
  await click("[data-action=walkIn]");
  await waitFor(() => document.querySelector("[data-walk-in-record=siteName]"));
  const role = $('wa-select[name="role"]');
  role.value = "Provider manager";
  role.dispatchEvent(new Event("change", { bubbles: true }));
  expect($("[data-walk-in-record=provider] wa-input").required).toBe(true);
  expect($("[data-walk-in-record=program]").hidden).toBe(true);
  expect($("[data-walk-in-record=siteName]").hidden).toBe(true);
  role.value = "Site manager";
  role.dispatchEvent(new Event("change", { bubbles: true }));
  expect($("[data-walk-in-record=siteName] wa-input").required).toBe(true);
  await click("[data-walk-in-record=siteName] [data-record-browse]");
  await click("[data-walk-in-browse-dialog] .btn-training-row");
  await waitFor(
    () =>
      document.querySelector("[data-walk-in-record=program] wa-input")
        ?.value === program.name,
  );
  expect($("[data-walk-in-record=siteName] wa-input").value).toBe(site.name);
  expect($("[data-walk-in-record=provider] wa-input").value).toBe(
    provider.name,
  );
});

test("keeps an unfocused note draft during a live refresh", async () => {
  let current = { ...session };
  let notes = [];
  await mountAdmin(`/training/${session.id}?view=notes`, {
    setup: (mock) => {
      mock.on("GET", /^training\//, ({ search }) => ({
        json: new URLSearchParams(search).has("roster")
          ? { roster: [] }
          : { session: current, attendees: [], notes },
      }));
    },
  });
  const selector = '[data-form="note"] wa-textarea';
  await waitFor(() => document.querySelector(selector));
  const field = $(selector);
  field.value = "Unfinished note";
  $("training-page h1").focus();
  current = { ...session, revision: session.revision + 1 };
  notes = [{ id: "remote-note", text: "Saved at another desk" }];
  await $("training-page").refresh();
  expect($(selector)).toBe(field);
  expect($(selector).value).toBe("Unfinished note");
  expect($("[data-training-note-list]").textContent).toContain(
    "Saved at another desk",
  );
});

test("shows roster attendance beside the total and asks before closing check-in", async () => {
  let current = { ...session };
  const roster = [
    { id: "expected" },
    { id: "absent" },
    { id: "another-absent" },
  ];
  const attendees = [{ id: "expected" }, { id: "walk-in", needsInvite: true }];
  const { api } = await mountAdmin(`/training/${session.id}?view=notes`, {
    setup: (mock) => {
      mock.on("GET", /^training\//, ({ search }) => ({
        json: new URLSearchParams(search).has("roster")
          ? { roster }
          : { session: current, attendees, notes: [] },
      }));
      mock.on("POST", /^training$/, ({ body }) => {
        current = {
          ...current,
          status: body.status,
          revision: current.revision + 1,
        };
        return { json: { session: current } };
      });
    },
  });
  await waitFor(() => document.querySelector("[data-training-summary]"));
  expect($("[data-training-summary]").textContent).toContain(
    t("training.inviteesCheckedIn", { count: 1 }),
  );
  expect($("[data-training-summary]").textContent).toContain(
    t("training.walkInsCheckedIn", { count: 1 }),
  );
  expect($("[data-training-summary]").textContent).toContain(
    t("training.attendancePercent", { percent: 33 }),
  );
  expect($('wa-textarea[name="text"]').getAttribute("label")).toBe(
    t("training.addGeneralNote"),
  );
  const toggle = '[data-training-toggle] [role="switch"]';
  expect($(toggle).getAttribute("aria-checked")).toBe("true");
  await fill('wa-textarea[name="text"]', "Draft training note");
  await click(toggle);
  expect($("[data-training-close-dialog] h2").textContent).toBe(
    t("training.confirmCloseTitle"),
  );
  expect(api.calls("POST", /^training$/)).toHaveLength(0);
  $("[data-training-close-dialog]").close("keep");
  await waitFor(() => !document.querySelector("[data-training-close-dialog]"));
  expect(api.calls("POST", /^training$/)).toHaveLength(0);
  await click(toggle);
  $("[data-training-close-dialog]").close("closed");
  await waitFor(
    () =>
      document.querySelector(toggle)?.getAttribute("aria-checked") === "false",
  );
  expect(api.calls("POST", /^training$/)[0].body.status).toBe("closed");
  expect($('wa-textarea[name="text"]').value).toBe("Draft training note");
  await click(toggle);
  expect($(toggle).getAttribute("aria-checked")).toBe("true");
  expect($('wa-textarea[name="text"]').value).toBe("Draft training note");
});

test.each([
  ["200 Example Street, San Francisco, CA 94102", false],
  ["", false],
  ["", true],
])(
  "saves the selected attendee with address %j (lookup fails: %s)",
  async (address, lookupFailed) => {
    const roster = ["Example", "Selected", "Other"].map((lastName) => {
      const details = {
        firstName: "James",
        lastName,
        email: `${lastName.toLowerCase()}@example.invalid`,
        role: "Site manager",
        provider: "New Povider",
        program: "New Progam",
        siteName: "730 Polks",
      };
      return {
        id: lastName.toLowerCase(),
        details: [details, { ...details, siteName: "Second Site" }],
      };
    });
    const provider = { providerId: "new-provider", name: "New Provider" };
    const program = {
      programId: "new-program",
      name: "New Program",
      providerId: provider.providerId,
    };
    const site = {
      siteId: "new-site",
      name: "730 Polk",
      providerName: provider.name,
      ...(lookupFailed
        ? {
            providerId: provider.providerId,
            leadProgramId: program.programId,
          }
        : {}),
    };
    let attendees = [];
    const { api } = await mountAdmin(`/training/${session.id}?view=checkIn`, {
      setup: (mock) => {
        mock.on("GET", /^training\/.*\?roster=1$/, () => ({
          json: { roster },
        }));
        mock.on("GET", /^training\/.*\?managers=1$/, () => ({
          json: { managers: [] },
        }));
        mock.on("GET", /^training\/.*\?targets=1$/, () => ({
          json: { providers: [provider], sites: [site] },
        }));
        mock.on("GET", /^programs$/, () => ({ json: { programs: [program] } }));
        mock.on("GET", /^sites\/new-site\?view=settings$/, () =>
          lookupFailed
            ? { status: 503, json: { error: "unavailable" } }
            : {
                json: {
                  items: [
                    {
                      sk: "#META",
                      address,
                      providerId: provider.providerId,
                      leadProgramId: program.programId,
                    },
                  ],
                },
              },
        );
        mock.on("GET", /^training\/[^?]+$/, () => ({
          json: { session, attendees, notes: [] },
        }));
        mock.on("POST", /^training$/, ({ body }) => {
          const attendee = {
            id: body.attendeeId,
            details: body.details,
            originals: [],
            group: 1,
          };
          attendees = [attendee];
          return { json: { attendee } };
        });
      },
    });
    await waitFor(() => document.querySelector('[data-form="search"]'));
    await fill('[data-form="search"] wa-input', "James");
    await waitFor(
      () => document.querySelectorAll('[data-action="review"]').length === 3,
    );
    await click('[data-action="review"][data-id="selected"]');
    await waitFor(() => document.querySelector('[data-form="checkIn"]'));
    expect($('[data-form="checkIn"] button[type="submit"]').textContent).toBe(
      t("training.saveCheckIn"),
    );
    expect($('wa-input[name="lastName"]').value).toBe("Selected");
    const save = $('[data-form="checkIn"] button[type="submit"]');
    expect(save.disabled).toBe(true);
    for (const [field, record] of [
      ["provider", provider],
      ["program", program],
      ["siteName", site],
    ]) {
      const selector = `[data-walk-in-record="${field}"]`;
      expect($(`${selector} wa-input`).getAttribute("aria-invalid")).toBe(
        "true",
      );
      expect($(`${selector} [data-record-status]`).textContent).toBe(
        t("training.chooseDirectoryRecord"),
      );
      expect($(`${selector} .btn-training-row`).textContent).toContain(
        record.name,
      );
    }
    for (const [field, record] of [
      ["provider", provider],
      ["program", program],
      ["siteName", site],
    ]) {
      const unresolved = $(`[data-walk-in-record="${field}"] wa-input`).value;
      await click(`[data-walk-in-record="${field}"] [data-record-browse]`);
      expect($("[data-walk-in-browse-dialog] wa-input").value).toBe(unresolved);
      expect(
        $("[data-walk-in-browse-dialog] .btn-training-row").textContent,
      ).toContain(record.name);
      await click("[data-walk-in-browse-dialog] .btn-training-row");
      await waitFor(
        () =>
          document.querySelector(`[data-walk-in-record="${field}"] wa-input`)
            ?.value === record.name,
      );
    }
    await waitFor(
      () => !$('[data-form="checkIn"] button[type="submit"]').disabled,
    );
    expect($('wa-input[name="site"]').value).toBe(address);
    await waitFor(
      () =>
        $('[data-walk-in-record="siteName"] [data-record-status]')
          .textContent ===
        (lookupFailed
          ? t("training.siteDetailsUnavailable")
          : address
            ? ""
            : t("training.siteAddressMissing")),
    );
    await submit('[data-form="checkIn"]');
    await waitFor(() => location.search === "?view=attendance");
    const saves = api.calls("POST", /^training$/);
    expect(saves).toHaveLength(1);
    expect(saves[0].body).toMatchObject({
      action: "checkIn",
      attendeeId: "selected",
      details: [
        {
          lastName: "Selected",
          provider: provider.name,
          program: program.name,
          siteName: site.name,
          siteId: site.siteId,
          site: address,
        },
      ],
    });
  },
);

test.each([false, true])(
  "search includes managers and a misspelled walk-in retains affiliations for the matched roster identity (Eventbrite: %s)",
  async (eventbrite) => {
    const provider = { providerId: "v1", name: "Synthetic Provider" };
    const program = {
      programId: "p1",
      providerId: "v1",
      name: "Synthetic Program",
    };
    const site = {
      siteId: "s1",
      providerName: provider.name,
      name: "Synthetic Site",
    };
    const affiliation = {
      provider: provider.name,
      program: program.name,
      siteName: site.name,
      role: "Site manager",
    };
    const roster = [
      {
        id: "roster-person",
        eventbrite,
        details: [
          {
            ...(eventbrite
              ? { provider: "", program: "", siteName: "", role: "" }
              : affiliation),
            firstName: "Sample",
            lastName: "Rivera",
            email: "sample@example.invalid",
          },
        ],
      },
    ];
    const managers = [
      {
        id: "manager-person",
        details: [
          {
            firstName: "Directory",
            lastName: "Manager",
            email: "manager@example.invalid",
            role: "Provider manager",
          },
        ],
      },
    ];
    const attendees = [];
    const { api } = await mountAdmin(`/training/${session.id}`, {
      setup: (mock) => {
        mock.on("GET", /^training\/[^?]+(?:\?revision=\d+)?$/, () => ({
          json: { session, attendees, notes: [] },
        }));
        mock.on("GET", /^training\/.*\?roster=1$/, () => ({
          json: { roster },
        }));
        mock.on("GET", /^training\/.*\?managers=1$/, () => ({
          json: { managers },
        }));
        mock.on("GET", /^training\/.*\?targets=1$/, () => ({
          json: { providers: [provider], sites: [site] },
        }));
        mock.on("GET", /^programs$/, () => ({ json: { programs: [program] } }));
        mock.on("GET", /^sites\/s1\?view=settings$/, () => ({
          json: {
            items: [{ sk: "#META", providerId: "v1", leadProgramId: "p1" }],
          },
        }));
        mock.on("POST", /^training$/, ({ body }) => {
          attendees.push({
            id: body.attendeeId,
            details: body.details,
            originals: [],
            group: 1,
          });
          return { json: { attendee: attendees[0] } };
        });
      },
    });
    await waitFor(() => document.querySelector('wa-input[name="search"]'));
    await fill('wa-input[name="search"]', "Directory Manger");
    await waitFor(() => document.querySelector("[data-action=reviewManager]"));
    await click("[data-action=walkIn]");
    await fill('wa-input[name="firstName"]', "Sample");
    await fill('wa-input[name="lastName"]', "Riverra");
    await fill('wa-input[name="email"]', "sample@example.invalid");
    await fill('wa-select[name="role"]', "Site manager");
    await fill("[data-walk-in-record=siteName] wa-input", "Synthetic Site");
    await click("[data-walk-in-record=siteName] .btn-training-row");
    await waitFor(
      () =>
        document.querySelector("[data-walk-in-record=program] wa-input")
          ?.value === program.name,
    );
    expect($(".training-check-in-footer p").textContent).toBe(
      t("training.checkInInvitationGuidance"),
    );
    await submit('[data-form="checkIn"]');
    await waitFor(() => document.querySelector("[data-training-match-dialog]"));
    expect(api.calls("POST", /^training$/)).toHaveLength(0);
    expect($("[data-training-match-dialog] h2").textContent).toBe(
      t("training.didYouMean"),
    );
    expect(
      document.querySelector("[data-training-match-dialog] input"),
    ).toBeNull();
    $("[data-training-match-dialog]").close("existing");
    await waitFor(() => api.calls("POST", /^training$/).length === 1);
    expect(api.calls("POST", /^training$/)[0].body).toMatchObject({
      attendeeId: "roster-person",
      details: [
        {
          lastName: "Rivera",
          role: "Site manager",
          providerId: provider.providerId,
          programId: program.programId,
          siteId: site.siteId,
          siteName: site.name,
        },
      ],
    });
    await waitFor(() => location.search === "?view=attendance");
    expect(document.querySelector("#site-unsaved-dialog[open]")).toBeNull();
  },
);

test("a closed session shows the closed notice without check-in controls", async () => {
  await mountAdmin(`/training/${session.id}?view=checkIn`, {
    setup: (mock) =>
      mock.on("GET", /^training\//, ({ search }) => ({
        json: search
          ? { roster: [] }
          : {
              session: { ...session, status: "closed" },
              attendees: [],
              notes: [],
            },
      })),
  });
  await waitFor(() => document.querySelector("[data-training-live]"));
  expect($("[data-training-live]").textContent).toBe(t("training.closedError"));
  expect(
    document.querySelector('wa-input[name="search"], [data-action="walkIn"]'),
  ).toBeNull();
  expect(document.querySelector('[data-action="export"]')).toBeTruthy();
});

test("the session list confirms closing and uses the current session revision", async () => {
  let current = { ...session, revision: 4 };
  const { api } = await mountAdmin("/training", {
    setup: (mock) => {
      mock.on("GET", /^training$/, () => ({ json: { sessions: [session] } }));
      mock.on("GET", /^training\//, () => ({
        json: { session: current, attendees: [], notes: [] },
      }));
      mock.on("POST", /^training$/, ({ body }) => {
        current = {
          ...current,
          status: body.status,
          revision: current.revision + 1,
        };
        return { json: { session: current } };
      });
    },
  });
  const selector = '[data-action="status"]';
  await waitFor(() => document.querySelector(selector));
  expect($(selector).textContent.trim()).toBe(t("training.openForCheckIn"));
  const resume = $(".training-resume");
  expect(resume.textContent).toBe(t("training.resumeCheckIn"));
  expect(resume.getAttribute("href")).toBe(
    `/training/${session.id}?view=checkIn`,
  );
  expect(resume.nextElementSibling).toBe($(selector));
  expect(
    $(".training-list").nextElementSibling.querySelector(
      '[data-action="newSession"]',
    ),
  ).toBeTruthy();
  await click(selector);
  expect(api.calls("POST", /^training$/)).toHaveLength(0);
  $("[data-training-close-dialog]").close("closed");
  await waitFor(() => $(selector).getAttribute("aria-checked") === "false");
  expect(document.querySelector(".training-resume")).toBeNull();
  expect(api.calls("POST", /^training$/)[0].body).toMatchObject({
    sessionId: session.id,
    status: "closed",
    revision: 4,
  });
  await click(selector);
  await waitFor(() => $(selector).getAttribute("aria-checked") === "true");
  expect(location.pathname).toBe("/training");
});

test.each(["xlsx", "csv"])(
  "imports a second %s file and opens the new attendee with blank affiliations",
  async (format) => {
    const contact = {
      firstName: "Sample",
      lastName: "Eventbrite",
      email: "eventbrite@example.invalid",
    };
    const added = {
      id: "eventbrite-attendee",
      eventbrite: true,
      details: [contact],
    };
    const provider = { providerId: "provider-id", name: "Sample Provider" };
    const program = {
      programId: "program-id",
      name: "Sample Program",
      providerId: provider.providerId,
    };
    const site = { siteId: "site-id", name: "Sample Site" };
    let checkedIn;
    const { api } = await mountAdmin("/training", {
      setup: (mock) => {
        mock.on("GET", /^training$/, () => ({ json: { sessions: [] } }));
        mock.on("GET", /^training\/.*\?roster=1$/, () => ({
          json: { roster: [added] },
        }));
        mock.on("GET", /^training\/.*\?targets=1$/, () => ({
          json: { providers: [provider], sites: [site] },
        }));
        mock.on("GET", /^training\/.*\?managers=1$/, () => ({
          json: { managers: [] },
        }));
        mock.on("GET", /^programs$/, () => ({ json: { programs: [program] } }));
        mock.on("GET", /^training\/[^?]+$/, () => ({
          json: {
            session,
            attendees: checkedIn ? [checkedIn] : [],
            notes: [],
          },
        }));
        mock.on("POST", /^training$/, ({ body }) => {
          if (body.action === "checkIn") {
            checkedIn = {
              id: added.id,
              details: body.details,
              originals: [],
              needsInvite: true,
              group: 1,
            };
            return { json: { attendee: checkedIn } };
          }
          return { json: { session } };
        });
      },
    });
    await waitFor(() => document.querySelector('[data-action="newSession"]'));
    await click('[data-action="newSession"]');
    const optional = $("[data-training-eventbrite-upload]");
    expect(optional.hidden).toBe(true);
    await fill('wa-input[name="sessionName"]', "Sample Training");
    await fill('wa-input[name="date"]', session.date);
    const mainUpload = new DataTransfer();
    const headers = [
      "Provider",
      "Program",
      "Site name",
      "Site address",
      "Site type",
      "Department",
      ...["Site manager", "Program manager", "Provider manager"].flatMap(
        (role) =>
          ["first name", "last name", "phone", "extension", "email"].map(
            (field) => `${role} ${field}`,
          ),
      ),
      "Program manager department",
    ];
    mainUpload.items.add(
      new File(
        [
          headers.join(",") +
            "\nSample Provider,Sample Program,Sample Site,,,,Initial,Attendee,,,initial@example.invalid",
        ],
        "roster.csv",
      ),
    );
    const mainFile = $("#training-roster-file");
    mainFile.files = mainUpload.files;
    mainFile.dispatchEvent(new Event("change", { bubbles: true }));
    expect(optional.hidden).toBe(false);
    expect($("#training-eventbrite-file").required).toBe(false);
    const fileInput = $("#training-eventbrite-file");
    const upload = new DataTransfer();
    const workbook = writeWorkbook([
      {
        name: "Attendees",
        rows: [
          [
            "Event Name",
            "Order Date",
            "First Name",
            "Last Name",
            "Email",
            "Date Attending",
            "What site (address or name) are you attending on behalf of?",
            "What agency are you attending on behalf of?",
          ],
          [
            "Sample Event",
            "",
            contact.firstName,
            contact.lastName,
            contact.email,
            "Other date",
            "Ignore this Site",
            "Ignore this agency",
          ],
        ],
      },
    ]);
    // Provide wildcard namespace lookup for Happy DOM on the synthetic XML documents.
    const parse = DOMParser.prototype.parseFromString;
    const parser = vi
      .spyOn(DOMParser.prototype, "parseFromString")
      .mockImplementation(function (source, mimeType) {
        const doc = parse.call(this, source, mimeType);
        for (const node of [doc, ...doc.getElementsByTagName("*")]) {
          node.getElementsByTagNameNS = (_, name) =>
            node.getElementsByTagName(name);
        }
        return doc;
      });
    const csv = [
      "Event Name,Order Date,First Name,Last Name,Email,Date Attending,What site (address or name) are you attending on behalf of?,What agency are you attending on behalf of?",
      `Sample Event,,${contact.firstName},${contact.lastName},${contact.email},Other date,Ignore this Site,Ignore this agency`,
    ].join("\n");
    const contents = format === "csv" ? csv : await workbook.arrayBuffer();
    upload.items.add(new File([contents], `eventbrite.${format}`));
    fileInput.files = upload.files;
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    try {
      await submit('[data-form="create"]');
      await waitFor(() => document.querySelector('[data-form="search"]'));
    } finally {
      parser.mockRestore();
    }
    expect(api.calls("POST", /^training$/)[0].body).toMatchObject({
      eventbrite: [contact],
      roster: [
        expect.objectContaining({
          details: [expect.objectContaining({ firstName: "Initial" })],
        }),
      ],
    });
    expect(document.querySelector("#training-eventbrite-file")).toBeNull();
    await fill('[data-form="search"] wa-input', "Eventbrite");
    await click('[data-action="review"][data-id="eventbrite-attendee"]');
    await waitFor(() => document.querySelector('[data-form="checkIn"]'));
    expect($('[name="firstName"]').value).toBe(contact.firstName);
    expect($('[name="lastName"]').value).toBe(contact.lastName);
    expect($('[name="email"]').value).toBe(contact.email);
    expect($('[data-form="checkIn"] button[type="submit"]').disabled).toBe(
      true,
    );
    await fill('wa-select[name="role"]', "Site manager");
    for (const field of ["provider", "program", "siteName"]) {
      expect($(`[data-walk-in-record="${field}"] wa-input`).value).toBe("");
    }
    expect($('[data-form="checkIn"] button[type="submit"]').disabled).toBe(
      true,
    );
    for (const [field, name] of [
      ["provider", provider.name],
      ["program", program.name],
      ["siteName", site.name],
    ]) {
      await fill(`[data-walk-in-record="${field}"] wa-input`, name);
      await click(`[data-walk-in-record="${field}"] .btn-training-row`);
    }
    expect($('[data-form="checkIn"] button[type="submit"]').disabled).toBe(
      false,
    );
    await submit('[data-form="checkIn"]');
    await waitFor(() => document.querySelector('[data-form="invite"]'));
    expect(new URLSearchParams(location.search).get("view")).toBe(
      "invitations",
    );
    expect($('wa-select[name="siteTarget"]').value).toBe(site.siteId);
    expect(api.calls("POST", /^training$/)[1].body).toMatchObject({
      action: "checkIn",
      attendeeId: added.id,
      details: [
        {
          ...contact,
          role: "Site manager",
          provider: provider.name,
          program: program.name,
          siteId: site.siteId,
        },
      ],
    });
  },
);

test("the roster info dialog explains the required headers without clearing the form", async () => {
  await mountAdmin("/training", {
    setup: (mock) =>
      mock.on("GET", /^training$/, () => ({ json: { sessions: [] } })),
  });
  await waitFor(() => document.querySelector('[data-action="newSession"]'));
  const createDialog = $("[data-training-create-dialog]");
  expect(createDialog.open).toBe(false);
  await click('[data-action="newSession"]');
  expect(createDialog.open).toBe(true);
  await fill('wa-input[name="sessionName"]', "Synthetic training");
  const fileInput = $("#training-roster-file");
  const start = $('[data-form="create"] button[type="submit"]');
  expect(fileInput.required).toBe(true);
  expect(start.disabled).toBe(true);
  const upload = new DataTransfer();
  upload.items.add(new File(["synthetic"], "roster.csv"));
  fileInput.files = upload.files;
  fileInput.dispatchEvent(new Event("change", { bubbles: true }));
  expect(start.disabled).toBe(false);
  fileInput.value = "";
  fileInput.dispatchEvent(new Event("change", { bubbles: true }));
  expect(start.disabled).toBe(true);
  await click('[data-action="rosterHelp"]');
  const dialog = $("[data-training-roster-help]");
  expect(dialog.textContent).toContain(t("training.rosterFormatColumns"));
  expect(dialog.textContent).toContain(t("training.rosterFormatContacts"));
  dialog.close();
  await waitFor(() => !document.querySelector("[data-training-roster-help]"));
  expect($('wa-input[name="sessionName"]').value).toBe("Synthetic training");
});

test("check-in validates contact details and protects a draft on cancel and tab navigation", async () => {
  const details = {
    firstName: "Sample",
    lastName: "Attendee",
    email: "sample@example.invalid",
    phone: "",
    role: "Site manager",
    provider: "Synthetic Provider",
    program: "Synthetic Program",
    siteName: "Synthetic Site",
  };
  const roster = [{ id: "expected", details: [details] }];
  const { api } = await mountAdmin(`/training/${session.id}`, {
    setup: (mock) => {
      mock.on("GET", /^training\/.*\?roster=1$/, () => ({ json: { roster } }));
      mock.on("GET", /^training\/.*\?managers=1$/, () => ({
        json: { managers: [] },
      }));
      mock.on("GET", /^training\/.*\?targets=1$/, () => ({
        json: {
          providers: [{ providerId: "provider-1", name: details.provider }],
          sites: [
            {
              siteId: "site-1",
              name: details.siteName,
              providerName: details.provider,
              providerId: "provider-1",
              leadProgramId: "program-1",
            },
          ],
        },
      }));
      mock.on("GET", /^programs$/, () => ({
        json: {
          programs: [
            {
              programId: "program-1",
              name: details.program,
              providerId: "provider-1",
            },
          ],
        },
      }));
      mock.on("GET", /^training\/[^?]+$/, () => ({
        json: { session, attendees: [], notes: [] },
      }));
    },
  });
  await waitFor(() => document.querySelector('wa-input[name="search"]'));
  await fill('wa-input[name="search"]', "Sample");
  await click('[data-action="review"]');
  await waitFor(() => document.querySelector('[data-form="checkIn"]'));
  const save = $('[data-form="checkIn"] button[type="submit"]');
  expect(save.disabled).toBe(false);
  await fill('wa-input[name="phone"]', "1234567890");
  expect(save.disabled).toBe(true);
  expect($('wa-input[name="phone"]').getAttribute("aria-invalid")).toBe("true");
  await fill('wa-input[name="phone"]', "+1 (415) 555-0100");
  expect(save.disabled).toBe(false);
  await fill('wa-input[name="email"]', "invalid");
  expect(save.disabled).toBe(true);
  await click('[data-form="checkIn"] [data-action="cancel"]');
  expect($("#site-unsaved-dialog").open).toBe(true);
  $("#site-unsaved-dialog").close("keep");
  await waitFor(() => !$("#site-unsaved-dialog").open);
  expect($('wa-input[name="email"]').value).toBe("invalid");
  await click('.entity-tabs [href$="?view=attendance"]');
  expect($("#site-unsaved-dialog").open).toBe(true);
  $("#site-unsaved-dialog").close("discard");
  await waitFor(() => location.search === "?view=attendance");
  expect(api.calls("POST", /^training$/)).toHaveLength(0);
});

test("reuses the roster and keeps search text when revisiting Check-in", async () => {
  let rosterReads = 0;
  const route = `/training/${session.id}`;
  await mountAdmin(route, {
    setup: (mock) => {
      mock.on("GET", /^training\//, ({ search }) => {
        const params = new URLSearchParams(search);
        if (params.has("roster")) {
          rosterReads++;
          return { json: { roster: [] } };
        }
        if (params.has("managers")) return { json: { managers: [] } };
        return { json: { session, attendees: [], notes: [] } };
      });
    },
  });
  const search = '[name="search"]';
  await waitFor(() => document.querySelector(search));
  await fill(search, "Example attendee");
  await click('a[href$="view=notes"]');
  await waitFor(() => document.querySelector('[data-form="note"]'));
  await click('a[href$="view=checkIn"]');
  await waitFor(() => document.querySelector(search));
  expect($(search).value).toBe("Example attendee");
  expect(rosterReads).toBe(1);
});

test("reads implicit spreadsheet coordinates and keeps explicit gaps", async () => {
  const workbook = writeWorkbook([
    { name: "Clean import", rows: [["A", "B"], ["C"], ["D", "E"]] },
  ]);
  const files = await unzip(await workbook.arrayBuffer());
  const path = "xl/worksheets/sheet1.xml";
  files.set(
    path,
    files
      .get(path)
      .replace('<row r="1">', "<row>")
      .replace('<c r="A1"', "<c")
      .replace('<c r="B1"', "<c")
      .replace('<row r="2">', '<row r="3">')
      .replace('<c r="A2"', '<c r="B3"')
      .replace('<row r="3"><c r="A3"', "<row><c")
      .replace(
        '<c r="B3" t="inlineStr"><is><t xml:space="preserve">E',
        '<c t="inlineStr"><is><t xml:space="preserve">E',
      ),
  );
  const { rows } = await readWorkbook(zip([...files]));
  expect(rows).toEqual([["A", "B"], [], [undefined, "C"], ["D", "E"]]);
});

test("progress links from the provider comparison to individual check-in dates", async () => {
  const provider = {
    providerId: "sample",
    name: "Sample Provider",
    count: 1,
    latest: "2026-11-02T20:00:00.000Z",
  };
  await mountAdmin("/training?view=progress", {
    setup: (mock) => {
      mock.on("GET", /^training\?progress=1/, ({ search }) => ({
        json: {
          providers: [
            {
              ...provider,
              people: new URLSearchParams(search).has("provider")
                ? [
                    {
                      personId: "sample-person",
                      name: "Sample Person",
                      latest: provider.latest,
                    },
                  ]
                : [],
            },
          ],
        },
      }));
    },
  });
  await click(
    'training-page a[href="/training?view=progress&provider=sample"]',
  );
  await waitFor(() =>
    document.querySelector('training-page a[href="/managers/sample-person"]'),
  );
  expect($('training-page a[href="/managers/sample-person"]').textContent).toBe(
    "Sample Person",
  );
});

test("Progress finds a site and sorts site counts in both directions", async () => {
  await mountAdmin("/training?view=progress", {
    setup: (mock) => {
      mock.on("GET", /^training\?progress=1$/, {
        json: {
          providers: [],
          sites: [
            { siteId: "a", name: "Alpha", count: 1 },
            { siteId: "b", name: "Bravo", count: 3 },
            { siteId: "c", name: "Charlie", count: 0 },
          ],
        },
      });
    },
  });
  const visibleSites = () =>
    [...document.querySelectorAll("tbody tr:not([hidden]) a")].map(
      (link) => link.textContent,
    );
  await waitFor(() => document.querySelector("[data-sort-count]"));
  await click("[data-sort-count]");
  expect(visibleSites()).toEqual(["Bravo", "Alpha", "Charlie"]);
  await click("[data-sort-count]");
  expect(visibleSites()).toEqual(["Charlie", "Alpha", "Bravo"]);
  await fill("[data-progress-search]", "BRAV");
  expect(visibleSites()).toEqual(["Bravo"]);
});

test.each([false, true])(
  "a roster check-in prompts only for an ambiguous directory match (%s)",
  async (ambiguous) => {
    const details = {
      firstName: "Sample",
      lastName: "Manager",
      email: "shared@example.invalid",
      phone: "+1 (415) 555-0100",
      role: "Site manager",
      provider: "Example Provider",
      program: "Example Program",
      siteName: "Example Site",
      siteId: "s1",
      providerId: "v1",
      programId: "p1",
    };
    const roster = [{ id: "rostered", details: [details] }];
    const candidates = [
      {
        personId: "person-1",
        firstName: "Sample",
        lastName: "One",
        email: details.email,
        primaryProviderId: "v1",
      },
      {
        personId: "person-2",
        firstName: "Sample",
        lastName: "Two",
        email: details.email,
        primaryProviderId: "v2",
      },
    ];
    const { api } = await mountAdmin(`/training/${session.id}`, {
      setup: (mock) => {
        mock.on("GET", /^training\/.*\?roster=1$/, { json: { roster } });
        mock.on("GET", /^training\/.*\?managers=1$/, {
          json: { managers: [] },
        });
        mock.on("GET", /^training\/.*\?targets=1$/, {
          json: {
            providers: [
              { providerId: "v1", name: details.provider },
              { providerId: "v2", name: "Other Provider" },
            ],
            sites: [
              {
                siteId: "s1",
                name: details.siteName,
                providerId: "v1",
                leadProgramId: "p1",
              },
            ],
          },
        });
        mock.on("GET", /^sites\/s1\?view=settings$/, {
          json: {
            items: [{ sk: "#META", providerId: "v1", leadProgramId: "p1" }],
          },
        });
        mock.on("GET", /^programs$/, {
          json: {
            programs: [
              { programId: "p1", name: details.program, providerId: "v1" },
            ],
          },
        });
        mock.on("GET", /^training\/[^?]+$/, {
          json: { session, attendees: [], notes: [] },
        });
        mock.on("POST", /^training$/, ({ body }) =>
          ambiguous && !body.personId
            ? {
                status: 409,
                json: { error: "training_roster_person_ambiguous", candidates },
              }
            : {
                json: {
                  attendee: {
                    id: "rostered",
                    personId: body.personId ?? "person-1",
                  },
                },
              },
        );
      },
    });
    await waitFor(() => document.querySelector('wa-input[name="search"]'));
    await fill('wa-input[name="search"]', "Sample");
    await click('[data-action="review"]');
    await waitFor(() => document.querySelector('[data-form="checkIn"]'));
    await waitFor(
      () => !$('[data-form="checkIn"] button[type="submit"]').disabled,
    );
    await submit('[data-form="checkIn"]');
    if (ambiguous) {
      await waitFor(() =>
        document.querySelector("[data-training-match-dialog]"),
      );
      expect(api.calls("POST", /^training$/)).toHaveLength(1);
      const dialog = $("[data-training-match-dialog]");
      expect(dialog.textContent).toContain("Other Provider");
      await click('[data-training-match-dialog] input[value="person-2"]');
      dialog.close("existing");
      await waitFor(() => api.calls("POST", /^training$/).length === 2);
      expect(api.calls("POST", /^training$/)[1].body.personId).toBe("person-2");
    }
    await waitFor(
      () => new URLSearchParams(location.search).get("view") === "attendance",
    );
    expect(api.calls("POST", /^training$/)).toHaveLength(ambiguous ? 2 : 1);
    expect(document.querySelector("[data-training-match-dialog]")).toBeNull();
  },
);

test("an open invitation review refreshes when mail completes without a session revision change", async () => {
  let status = "sending";
  const attendee = {
    id: "10000000-0000-4000-8000-000000000011",
    needsInvite: true,
    invitation: true,
    details: [
      {
        firstName: "Sample",
        lastName: "Person",
        email: "sample@example.invalid",
        role: "Site manager",
      },
    ],
  };
  const { api } = await mountAdmin(
    `/training/${session.id}?view=invitations&invite=${attendee.id}`,
    {
      setup: (mock) => {
        mock.on("GET", /^training\/.*\?roster=1$/, { json: { roster: [] } });
        mock.on("GET", /^training\/.*\?targets=1$/, {
          json: { sites: [], providers: [] },
        });
        mock.on(
          "GET",
          /^training\/[^?]+(?:\?revision=\d+.*)?$/,
          ({ search }) => ({
            json: search
              ? {
                  unchanged: true,
                  ...(new URLSearchParams(search).has("watchInvitations")
                    ? {
                        deliveryUpdates: [
                          { id: attendee.id, invitationStatus: status },
                        ],
                      }
                    : {}),
                }
              : {
                  session,
                  attendees: [{ ...attendee, invitationStatus: status }],
                  notes: [],
                },
          }),
        );
      },
    },
  );
  await waitFor(() =>
    document.querySelector('[data-invitation-status="sending"]'),
  );
  expect(document.querySelector('[data-form="invite"]')).toBeTruthy();
  status = "accepted";
  await $("training-page").refresh();
  expect(
    document.querySelector('[data-invitation-status="accepted"]'),
  ).toBeTruthy();
  expect(document.querySelector('[data-form="invite"]')).toBeNull();
  await $("training-page").refresh();
  expect(api.calls("GET", /\?revision=1$/)).toHaveLength(1);
});
