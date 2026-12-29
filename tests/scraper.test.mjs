import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

const SAMPLE_API_RESPONSE = {
  Data: [
    {
      Number: "100/15.03.2026",
      Hash: "abc123",
      DocumentTypeName: "Удостоверение за въвеждане в експлоатация на строеж",
      Status: null,
      TakeEffect: { DateTime: null, FilterText: null },
      Issuer: "Кмет на район Лозенец",
      Employer: "",
      ConstructionalOversightName: '"Стройконтрол" ЕООД',
      Object: "Жилищна сграда с подземен гараж",
      Region: "Лозенец",
      Scope: "Местност: Лозенец, Адрес: ул. Тинтява 15",
    },
    {
      Number: "99/14.03.2026",
      Hash: "def456",
      DocumentTypeName: "Разрешение за строеж",
      Status: "Влязъл в сила",
      TakeEffect: { DateTime: "2026-03-20", FilterText: null },
      Issuer: "Главен архитект на СО - р-н \"Младост\"",
      Employer: '"ГРУП-7" ЕООД',
      ConstructionalOversightName: "",
      Object: "Многофамилна жилищна сграда с подземен гараж",
      Region: "Младост",
      Scope: "Адрес: бул. Александър Малинов 51",
    },
  ],
  Total: 2,
};

describe("normalizeRecord", () => {
  let normalizeRecord;

  beforeEach(async () => {
    const mod = await import("../scripts/scrape.mjs");
    normalizeRecord = mod.normalizeRecord;
  });

  it("splits Number into number and date", () => {
    const result = normalizeRecord({
      Number: "100/15.03.2026",
      Object: "Test",
      Region: "Лозенец",
    });
    expect(result.number).toBe("100");
    expect(result.date).toBe("15.03.2026");
  });

  it("handles missing fields gracefully", () => {
    const result = normalizeRecord({ Number: "", Object: "", Region: "" });
    expect(result.number).toBe("");
    expect(result.region).toBe("");
    expect(result.employer).toBe("");
  });

  it("preserves all fields from Act 16 response", () => {
    const result = normalizeRecord(SAMPLE_API_RESPONSE.Data[0]);
    expect(result.issuer).toBe("Кмет на район Лозенец");
    expect(result.constructionOversight).toBe('"Стройконтрол" ЕООД');
    expect(result.object).toBe("Жилищна сграда с подземен гараж");
    expect(result.scope).toContain("Тинтява");
  });

  it("preserves employer field from building permits", () => {
    const result = normalizeRecord(SAMPLE_API_RESPONSE.Data[1]);
    expect(result.employer).toBe('"ГРУП-7" ЕООД');
    expect(result.documentType).toBe("Разрешение за строеж");
    expect(result.region).toBe("Младост");
  });

  it("handles null status and takeEffect", () => {
    const result = normalizeRecord(SAMPLE_API_RESPONSE.Data[0]);
    expect(result.status).toBeNull();
    expect(result.takeEffect).toBeNull();
  });

  it("preserves non-null status", () => {
    const result = normalizeRecord(SAMPLE_API_RESPONSE.Data[1]);
    expect(result.status).toBe("Влязъл в сила");
    expect(result.takeEffect).toBe("2026-03-20");
  });
});

describe("REGISTERS config", () => {
  it("defines act16 and permits with correct paths", async () => {
    const { REGISTERS } = await import("../scripts/scrape.mjs");
    expect(REGISTERS.act16).toBeDefined();
    expect(REGISTERS.permits).toBeDefined();
    expect(REGISTERS.act16.readPath).toContain("ExploitationBuildings");
    expect(REGISTERS.permits.readPath).toContain("BuildingPermits");
  });
});

const DATA_FILES = [
  { file: "certificates.json", key: "certificates" },
  { file: "permits.json", key: "permits" },
];

const REQUIRED_FIELDS = [
  "number",
  "date",
  "documentType",
  "issuer",
  "object",
  "region",
  "scope",
];

describe.each(DATA_FILES)("data integrity: $file", ({ file, key }) => {
  let data;

  beforeEach(() => {
    data = JSON.parse(
      readFileSync(resolve(__dirname, "..", "data", file), "utf-8")
    );
  });

  it("has valid structure", () => {
    expect(data).toHaveProperty("lastUpdated");
    expect(data).toHaveProperty("total");
    expect(data).toHaveProperty(key);
    expect(Array.isArray(data[key])).toBe(true);
    expect(data.total).toBe(data[key].length);
  });

  it("each record has required fields", () => {
    data[key].forEach((record) => {
      REQUIRED_FIELDS.forEach((field) => {
        expect(record).toHaveProperty(field);
      });
    });
  });

  it("dates are in DD.MM.YYYY format", () => {
    const dateRegex = /^\d{2}\.\d{2}\.\d{4}$/;
    data[key].forEach((record) => {
      expect(record.date).toMatch(dateRegex);
    });
  });

  it("records are sorted by date descending", () => {
    const parseDate = (s) => {
      const [d, m, y] = s.split(".");
      return new Date(+y, +m - 1, +d);
    };

    for (let i = 1; i < data[key].length; i++) {
      const prev = parseDate(data[key][i - 1].date);
      const curr = parseDate(data[key][i].date);
      expect(prev.getTime()).toBeGreaterThanOrEqual(curr.getTime());
    }
  });
});

describe("searchQueryId extraction", () => {
  it("regex extracts searchQueryId from HTML", () => {
    const html = '<form action="/Search?searchQueryId=abc-123-def">';
    const regex = /searchQueryId=([a-f0-9-]+)/;
    const match = html.match(regex);
    expect(match).not.toBeNull();
    expect(match[1]).toBe("abc-123-def");
  });
});

describe("change log for email alerts", () => {
  it("finds records that are new by number and date", async () => {
    const { mergeRecords } = await import("../scripts/scrape.mjs");
    const existing = [{ number: "1", date: "01.10.2026" }, { number: "2", date: "02.10.2026" }];
    const incoming = [{ number: "2", date: "02.10.2026" }, { number: "3", date: "03.10.2026" }, { number: "1", date: "05.10.2026" }];
    expect(mergeRecords(existing, incoming).added.map((r) => `${r.number}/${r.date}`)).toEqual(["3/03.10.2026", "1/05.10.2026"]);
  });

  it("leaves documents from an archive backfill out of the emails", async () => {
    const { announceable } = await import("../scripts/scrape.mjs");
    const now = new Date("2026-12-29T08:00:00Z");
    const added = [{ number: "7", date: "20.12.2026" }, { number: "14", date: "01.12.2026", slug: "14-01122026-2" }, { number: "9", date: "03.05.2023" }];
    expect(announceable(added, now)).toEqual(["7-20122026", "14-01122026-2"]);
  });

  it("appends runs with additions and prunes old entries", async () => {
    const { appendChanges } = await import("../scripts/scrape.mjs");
    const now = new Date("2026-10-16T08:05:00Z");
    const log = { entries: [{ at: "2026-07-01T08:00:00Z", act16: ["1-01072026"] }, { at: "2026-10-15T08:00:00Z", permits: ["5-14102026"] }] };
    const next = appendChanges(log, { act16: ["9-15102026"], permits: [] }, now);
    expect(next.entries.map((e) => e.at)).toEqual(["2026-10-15T08:00:00Z", "2026-10-16T08:05:00.000Z"]);
    expect(next.entries[1]).toMatchObject({ act16: ["9-15102026"], permits: [] });
    expect(appendChanges(next, { act16: [] }, now).entries).toHaveLength(2);
  });
});

describe("permits with the same number and date", () => {
  const doc = (region, extra = {}) => ({ number: "14", date: "03.12.2026", region, object: region, ...extra });

  it("keeps the permits of different районs and gives the later one its own address", async () => {
    const { mergeRecords, recordSlug } = await import("../scripts/scrape.mjs");
    const { merged, added } = mergeRecords([doc("Изгрев")], [doc("Люлин"), doc("Изгрев"), doc("Младост")]);
    expect(added.map((r) => r.region)).toEqual(["Люлин", "Младост"]);
    expect(Object.fromEntries(merged.map((r) => [r.region, recordSlug(r)]))).toEqual({
      "Изгрев": "14-03122026", "Люлин": "14-03122026-2", "Младост": "14-03122026-3",
    });
  });

  it("does not add the same permit again on the next run", async () => {
    const { mergeRecords } = await import("../scripts/scrape.mjs");
    const incoming = [doc("Люлин"), doc("Изгрев")];
    const first = mergeRecords([doc("Изгрев")], incoming).merged;
    const second = mergeRecords(first, incoming);
    expect(second.added).toEqual([]);
    expect(second.merged).toEqual(first);
    expect(mergeRecords([doc("")], [doc("Люлин")]).added).toEqual([]);
  });

  it("uses the same address on the site, the map and in the register list", async () => {
    const { recordKey } = await import("../scripts/geo-lib.mjs");
    const { recordSlug } = await import("../src/lib/data.ts");
    const twin = doc("Люлин", { slug: "14-03122026-2" });
    expect(recordSlug(twin)).toBe("14-03122026-2");
    expect(recordKey("permits", twin)).toBe("permits:14-03122026-2");
  });
});

describe("blocked source", () => {
  it("recognises the firewall page of the municipality", async () => {
    const { isBlockedPage } = await import("../scripts/scrape.mjs");
    expect(isBlockedPage("<title>Търсената страница е блокирана</title>")).toBe(true);
    expect(isBlockedPage('<form action="/Search?searchQueryId=abc-123-def">')).toBe(false);
  });
});
