import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

const BASE_URL = "https://nag.sofia.bg";
const PAGE_SIZE = 50;
const MAX_PAGES = 400; // safety stop; a run normally ends at the first page older than its period
const PAGE_PAUSE_MS = 250;
const SEARCH_QUERY_REGEX = /searchQueryId=([a-f0-9-]+)/;
const DATA_DIR = resolve(__dirname, "..", "data");
// Says who is asking. The municipality's firewall stops programs that pretend to be a browser,
// and НАГ can see who to contact or refuse.
export const USER_AGENT = "akt16.org register sync (+https://akt16.org/)";

export const REGISTERS = {
  act16: {
    id: "act16",
    label: "Акт 16 — Удостоверения за експлоатация",
    pagePath: "/RegisterCertificateForExploitationBuildings",
    searchPath: "/RegisterCertificateForExploitationBuildings/Search",
    readPath: "/RegisterCertificateForExploitationBuildings/Read",
    outputFile: "certificates.json",
    dataKey: "certificates",
  },
  permits: {
    id: "permits",
    label: "Разрешения за строеж",
    pagePath: "/RegisterBuildingPermitsPortal/Index",
    searchPath: "/RegisterBuildingPermitsPortal/Search",
    readPath: "/RegisterBuildingPermitsPortal/Read",
    outputFile: "permits.json",
    dataKey: "permits",
    // The районs publish permits late: a quarter of the new ones are over 90 days old, some almost two years.
    minDaysBack: 730,
  },
};

function buildDateRange(daysBack = 90) {
  const to = new Date();
  const from = new Date();
  from.setDate(from.getDate() - daysBack);

  const fmt = (d) =>
    `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")}.${d.getFullYear()}`;

  return { from: fmt(from), to: fmt(to) };
}

/** The firewall of the municipality answers 200 with a refusal or a captcha instead of the register. */
export function isBlockedPage(html) {
  return /страница е блокирана|URL бе блокиран|проверка за сигурност|не сте робот/i.test(html);
}

async function initSession(register) {
  const res = await fetch(`${BASE_URL}${register.pagePath}`, {
    headers: { "User-Agent": USER_AGENT },
  });
  const html = await res.text();
  const cookies = res.headers.getSetCookie?.() ?? [];
  const match = html.match(SEARCH_QUERY_REGEX);

  if (!match) {
    if (isBlockedPage(html)) {
      throw new Error(
        `НАГ отказва достъп до ${register.label}: вместо регистъра връща отказ или проверка „не сте робот“. ` +
          "Данните в сайта остават от последното успешно събиране. Достъпът се урежда с НАГ, не с нов опит."
      );
    }
    throw new Error(
      `Could not extract searchQueryId from ${register.label}`
    );
  }

  return {
    searchQueryId: match[1],
    cookieHeader: cookies.map((c) => c.split(";")[0]).join("; "),
  };
}

async function submitSearch(register, searchQueryId, cookieHeader, dateRange) {
  const params = new URLSearchParams({
    searchQueryId,
    FromDate: dateRange.from,
    ToDate: dateRange.to,
    StatusId: "",
  });

  const res = await fetch(`${BASE_URL}${register.searchPath}?${params}`, {
    headers: {
      "User-Agent": USER_AGENT,
      "X-Requested-With": "XMLHttpRequest",
      Cookie: cookieHeader,
      Referer: `${BASE_URL}${register.pagePath}`,
    },
  });

  if (!res.ok) {
    throw new Error(`Search failed for ${register.label}: ${res.status}`);
  }

  return res.text();
}

async function fetchPage(register, searchQueryId, cookieHeader, page) {
  const params = new URLSearchParams({
    searchQueryId,
    page: String(page),
    pageSize: String(PAGE_SIZE),
  });

  const res = await fetch(`${BASE_URL}${register.readPath}?${params}`, {
    headers: {
      "User-Agent": USER_AGENT,
      "X-Requested-With": "XMLHttpRequest",
      Accept: "application/json",
      Cookie: cookieHeader,
      Referer: `${BASE_URL}${register.pagePath}`,
    },
  });

  if (!res.ok) {
    throw new Error(
      `Read failed for ${register.label} page ${page}: ${res.status}`
    );
  }

  return res.json();
}

export function normalizeRecord(raw) {
  const [number, dateStr] = (raw.Number ?? "").split("/");
  return {
    number: number?.trim() ?? "",
    date: dateStr?.trim() ?? "",
    documentType: raw.DocumentTypeName ?? "",
    status: raw.Status ?? null,
    takeEffect: raw.TakeEffect?.DateTime ?? null,
    issuer: raw.Issuer ?? "",
    employer: raw.Employer ?? "",
    constructionOversight: raw.ConstructionalOversightName ?? "",
    object: raw.Object ?? "",
    region: raw.Region ?? "",
    scope: raw.Scope ?? "",
  };
}

/** @deprecated Use normalizeRecord instead */
export const normalizeCertificate = normalizeRecord;

function loadExisting(outputFile) {
  const filePath = resolve(DATA_DIR, outputFile);
  if (!existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf-8"));
    return raw.records ?? raw.certificates ?? raw.permits ?? [];
  } catch {
    return [];
  }
}

/**
 * URL slug of a document. Every район numbers its own permits, so two documents can share
 * number and date; the later one carries its own `slug` (`14-03122026-2`).
 */
export function recordSlug(record) {
  return record.slug ?? `${record.number}-${record.date.replace(/\./g, "")}`;
}

/** The район of a record. When the column is empty, the issuer often names it: Главен архитект на СО - р-н "Младост". */
function districtOf(record) {
  return record.region || record.issuer?.match(/р-н\s*[„"“]([^"“”]+)["“”]/)?.[1] || "";
}

/** Same number and date in the same район. A row without a known район matches any. */
function isSameDocument(a, b) {
  const [first, second] = [districtOf(a), districtOf(b)];
  return !first || !second || first === second;
}

/**
 * Adds the records of `incoming` that are not in `existing` yet, newest first. Existing
 * records keep their slug, so published URLs never change.
 */
export function mergeRecords(existing, incoming) {
  const byNumber = new Map();
  const put = (record) => {
    const key = `${record.number}/${record.date}`;
    byNumber.set(key, [...(byNumber.get(key) ?? []), record]);
  };
  existing.forEach(put);

  const added = [];
  for (const record of incoming) {
    const twins = byNumber.get(`${record.number}/${record.date}`) ?? [];
    if (twins.some((t) => isSameDocument(t, record))) continue;
    const fresh = twins.length ? { ...record, slug: `${recordSlug(record)}-${twins.length + 1}` } : record;
    put(fresh);
    added.push(fresh);
  }

  const merged = [...existing, ...added].sort(
    (a, b) => parseDate(b.date).getTime() - parseDate(a.date).getTime()
  );
  return { merged, added };
}

export function parseDate(dateStr) {
  const [day, month, year] = dateStr.split(".");
  return new Date(+year, +month - 1, +day);
}

export async function scrapeRegister(register, requestedDays = 90) {
  const daysBack = Math.max(requestedDays, register.minDaysBack ?? 0);
  console.log(`\n--- Scraping: ${register.label} (last ${daysBack} days) ---`);

  const dateRange = buildDateRange(daysBack);
  console.log(`Date range: ${dateRange.from} - ${dateRange.to}`);

  const { searchQueryId, cookieHeader } = await initSession(register);
  console.log(`Session initialized (queryId: ${searchQueryId})`);

  await submitSearch(register, searchQueryId, cookieHeader, dateRange);
  console.log("Search submitted");

  // The permits register ignores the dates in the search and returns everything, newest first.
  const cutoff = parseDate(dateRange.from).getTime();
  const allRecords = [];
  let page = 1;
  let total = 0;

  while (page <= MAX_PAGES) {
    const result = await fetchPage(register, searchQueryId, cookieHeader, page);
    total = result.Total ?? 0;

    if (!result.Data?.length) break;

    const inPeriod = result.Data.map(normalizeRecord).filter((r) => !(parseDate(r.date).getTime() < cutoff));
    if (!inPeriod.length) break;
    allRecords.push(...inPeriod);

    console.log(
      `Page ${page}: ${result.Data.length} records (${allRecords.length}/${total})`
    );

    if (page * PAGE_SIZE >= total) break;
    page++;
    await new Promise((done) => setTimeout(done, PAGE_PAUSE_MS));
  }

  console.log(`Scraped ${allRecords.length} records for ${register.label}`);
  return allRecords;
}

export const CHANGES_FILE = "changes.json";
export const CHANGES_KEEP_DAYS = 60;

/** Permits can be published almost two years late and are still news. Anything older is archive backfill. */
export const CHANGES_MAX_AGE_DAYS = 730;
/** Permits with their own `slug` were dropped by earlier runs, so an older one is a recovery, not news. */
export const RECOVERED_MAX_AGE_DAYS = 90;

/** Slugs of the added records to announce by email. */
export function announceable(added, now = new Date()) {
  return added
    .filter((r) => {
      const maxAge = r.slug ? RECOVERED_MAX_AGE_DAYS : CHANGES_MAX_AGE_DAYS;
      return parseDate(r.date).getTime() >= now.getTime() - (maxAge + 1) * 86400000;
    })
    .map(recordSlug);
}

/**
 * Appends one scrape run to the change log used by the daily email alerts and
 * drops entries older than `keepDays`. `added` maps register id → new record slugs.
 */
export function appendChanges(log, added, now = new Date(), keepDays = CHANGES_KEEP_DAYS) {
  const cutoff = new Date(now.getTime() - keepDays * 86400000).toISOString();
  const entries = (log?.entries ?? []).filter((e) => e.at >= cutoff);
  const total = Object.values(added).reduce((n, keys) => n + keys.length, 0);
  if (total > 0) entries.push({ at: now.toISOString(), ...added });
  return { version: 1, keepDays, entries };
}

function loadChanges() {
  const filePath = resolve(DATA_DIR, CHANGES_FILE);
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf-8"));
  } catch {
    return null;
  }
}

export async function scrapeAndSave(registerIds = ["act16", "permits"], daysBack = 90) {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }

  const results = {};
  const added = {};

  for (const id of registerIds) {
    const register = REGISTERS[id];
    if (!register) {
      console.warn(`Unknown register: ${id}, skipping`);
      continue;
    }

    const incoming = await scrapeRegister(register, daysBack);
    const existing = loadExisting(register.outputFile);
    const { merged, added: fresh } = mergeRecords(existing, incoming);
    // An empty register means a first run: everything would look new, so nothing is logged.
    if (existing.length > 0) added[id] = announceable(fresh);

    const output = {
      lastUpdated: new Date().toISOString(),
      registerId: register.id,
      registerLabel: register.label,
      total: merged.length,
      [register.dataKey]: merged,
    };

    const filePath = resolve(DATA_DIR, register.outputFile);
    writeFileSync(filePath, JSON.stringify(output, null, 2), "utf-8");
    console.log(
      `Saved ${merged.length} records to ${register.outputFile} (${merged.length - existing.length} new)`
    );

    results[id] = output;
  }

  const changes = appendChanges(loadChanges(), added);
  writeFileSync(resolve(DATA_DIR, CHANGES_FILE), JSON.stringify(changes, null, 1) + "\n", "utf-8");
  console.log(`Change log: ${Object.entries(added).map(([id, keys]) => `${id} +${keys.length}`).join(", ") || "no new records"}`);

  return results;
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const daysBack = parseInt(process.argv[2] ?? "90", 10);
  const registerArg = process.argv[3];
  const registerIds = registerArg
    ? registerArg.split(",")
    : Object.keys(REGISTERS);

  scrapeAndSave(registerIds, daysBack).catch((err) => {
    console.error("Scrape failed:", err);
    process.exit(1);
  });
}
