import { chromium as playwrightChromium } from "playwright-core";
import chromium from "@sparticuz/chromium";

const BASE_URL = (process.env.BASE_URL || "https://www.egybest.co.in").replace(/\/+$/, "");
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const EN_DIGITS = "0123456789";
const NOISE = new Set([
  "hd", "cam", "webrip", "bluray", "mtrjm", "fylm", "mslsl",
  "مشاهدة", "فيلم", "مسلسل", "مترجم", "مترجمة", "مدبلج",
  "اون", "أون", "لاين", "اونلاين",
]);

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const cache = new Map();
let browserQueue = Promise.resolve();

function logInfo(msg, meta = null) {
  if (meta !== null) {
    console.log(`[extract] ${msg}`, meta);
  } else {
    console.log(`[extract] ${msg}`);
  }
}

function logWarn(msg, meta = null) {
  if (meta !== null) {
    console.warn(`[extract] ${msg}`, meta);
  } else {
    console.warn(`[extract] ${msg}`);
  }
}

function norm(value = "") {
  let s = String(value);
  s = s.replace(/[٠-٩]/g, (d) => EN_DIGITS[AR_DIGITS.indexOf(d)]).toLowerCase();
  s = s.normalize("NFKD").replace(/\p{Mn}/gu, "");
  s = s.replace(/[^\p{L}\p{N}_\s]/gu, " ");
  return s.replace(/\s+/g, " ").trim();
}

function cleanTokens(text, year = "") {
  return norm(text)
    .split(" ")
    .filter((w) => w && !NOISE.has(w) && w !== String(year))
    .filter((w) => w.length > 1 || /^\d+$/.test(w));
}

function makeCacheKey(title, year, season, episode) {
  return `${norm(title)}|${String(year || "").trim()}|${season || ""}|${episode || ""}`;
}

function getCached(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return { ...entry.payload, cached: true };
}

function setCached(key, payload) {
  if (payload?.ok && payload?.embed_url) {
    cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, payload: { ...payload } });
  }
}

function isSeriesItem(item, preferSeries = false) {
  if (preferSeries) return true;
  if (Boolean(item?.is_series)) return true;
  const typeStr = String(item?.type || "").toLowerCase();
  if (["series", "tv", "show", "mslsl"].includes(typeStr)) return true;
  const combined = `${item?.url || ""} ${item?.name || ""} ${item?.original_title || ""}`;
  return /(\bmslsl\b|مسلسل|\/series\/|\/season\/)/i.test(combined);
}

function pickBestResult(results, title, year = "", preferSeries = false) {
  if (!Array.isArray(results) || !results.length) return null;

  const targetNorm = norm(title);
  const targetTokens = cleanTokens(title, year);
  const targetYear = /^\d+$/.test(String(year || "").trim()) ? Number(String(year).trim()) : null;

  let bestItem = null;
  let bestScore = -1e9;

  for (const item of results) {
    if (!item || typeof item !== "object") continue;

    const seriesFlag = isSeriesItem(item, false);
    if (preferSeries && !seriesFlag) continue;
    if (!preferSeries && seriesFlag) continue;

    const orig = norm(item.original_title || "");
    const name = norm(item.name || "");
    const combined = `${orig} ${name}`.trim();

    const hits = targetTokens.filter((w) => ` ${combined} `.includes(` ${w} `)).length;
    if (targetTokens.length && hits === 0) continue;

    let score = hits * 20;
    if (targetNorm && orig === targetNorm) {
      score += 60;
    } else if (targetNorm && orig.includes(targetNorm)) {
      score += 35;
    } else if (targetNorm && name.includes(targetNorm)) {
      score += 25;
    }

    const penaltyWords = ["making", "behind", "scenes", "documentary", "وثائقي", "كواليس"];
    if (
      penaltyWords.some(
        (pw) => ` ${orig} `.includes(` ${pw} `) && !` ${targetNorm} `.includes(` ${pw} `)
      )
    ) {
      score -= 35;
    }

    const rawYear = item.year;
    if (targetYear !== null && rawYear !== null && rawYear !== undefined && String(rawYear).trim() !== "") {
      const normalizedYear = Number(
        String(rawYear).replace(/[٠-٩]/g, (d) => EN_DIGITS[AR_DIGITS.indexOf(d)])
      );
      if (!Number.isNaN(normalizedYear)) {
        if (normalizedYear === targetYear) score += 40;
        else score -= 60;
      }
    }

    if (item.fully_synced) score += 5;

    if (score > bestScore) {
      bestScore = score;
      bestItem = item;
    }
  }

  return bestItem;
}

function buildSlug(item, isSeries = false) {
  const name = String(item?.name || "").trim().toLowerCase();
  const orig = String(item?.original_title || "").trim().toLowerCase();
  const year = String(item?.year || "").trim();

  const replacements = {
    "فيلم": "fylm",
    "مسلسل": "mslsl",
    "مترجم": "mtrjm",
    "مترجمة": "mtrjm",
    "مدبلج": "mdblj",
  };

  let temp = name;
  for (const [ar, en] of Object.entries(replacements)) {
    temp = temp.replace(
      new RegExp(`(^|[^\\p{L}\\p{N}_])${ar}(?=$|[^\\p{L}\\p{N}_])`, "gu"),
      (_match, prefix) => `${prefix}${en}`
    );
  }

  let slug = temp.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (!slug && orig) {
    slug = orig.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (year && !slug.includes(year)) slug = `${slug}-${year}`;
    if (isSeries && !slug.endsWith("-mslsl")) slug = `${slug}-mslsl`;
  }

  return slug;
}

async function clickSearchIconAndType(page, title) {
  const iconSelectors = [
    "button[aria-label*='بحث']",
    "button[aria-label*='Search' i]",
    "[class*='search'] button",
    "[class*='search-icon']",
    "[class*='searchIcon']",
    "header button",
    "nav button",
  ];
  const inputSelectors = [
    "input[type='search']",
    "input[placeholder*='بحث']",
    "input[placeholder*='Search' i]",
    "header input",
    "nav input",
    "input[name*='s']",
    "input[class*='search' i]",
    "input[id*='search' i]",
  ];

  async function getVisibleInput() {
    for (const selector of inputSelectors) {
      const loc = page.locator(selector);
      const count = await loc.count();
      for (let i = 0; i < Math.min(count, 5); i++) {
        const item = loc.nth(i);
        try {
          if (await item.isVisible()) return item;
        } catch (err) {
          logWarn("Error checking search input visibility", err?.message || err);
        }
      }
    }
    return null;
  }

  let box = await getVisibleInput();
  if (!box) {
    for (const selector of iconSelectors) {
      const loc = page.locator(selector);
      const count = await loc.count();
      for (let i = 0; i < Math.min(count, 8); i++) {
        const btn = loc.nth(i);
        try {
          if (await btn.isVisible()) {
            await btn.click();
            await page.waitForTimeout(800);
            box = await getVisibleInput();
            if (box) {
              logInfo(`Clicked search icon (${selector})`);
              break;
            }
          }
        } catch (err) {
          logWarn(`Error clicking search icon (${selector})`, err?.message || err);
        }
      }
      if (box) break;
    }
  }

  if (!box) {
    logInfo("No visible search input found, trying '/' shortcut");
    await page.keyboard.press("/");
    await page.waitForTimeout(800);
    box = await getVisibleInput();
  }

  if (!box) return false;

  await box.click();
  await box.fill("");
  await box.type(title, { delay: 130 });
  logInfo(`Typed title into search box: ${title}`);
  return true;
}

async function fetchSearchResultsViaUI(page, title) {
  let capturedResults = [];

  const onResponse = async (response) => {
    try {
      const url = response.url();
      if (!url.includes("loader=searchPage") && !url.includes("/search/")) return;
      if (response.status() !== 200) return;
      const txt = await response.text();
      const data = JSON.parse(txt);
      if (data && typeof data === "object" && Array.isArray(data.results) && data.results.length) {
        capturedResults = data.results;
      }
    } catch (err) {
      logWarn("Failed parsing search network response", err?.message || err);
    }
  };

  page.on("response", onResponse);
  try {
    logInfo("Opening home page for search", { baseUrl: BASE_URL });
    await page.goto(BASE_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(3000);

    const typed = await clickSearchIconAndType(page, title);
    if (!typed) {
      logWarn("Could not reach search input");
      return [];
    }

    for (let i = 0; i < 16; i++) {
      if (capturedResults.length) break;
      await page.waitForTimeout(500);
    }

    return capturedResults;
  } finally {
    page.off("response", onResponse);
  }
}

async function openSeasonAndEpisode(page, titleBaseUrl, season, episode) {
  const cleanBase = titleBaseUrl.replace(/\/+$/, "");
  const seasonUrl = `${cleanBase}/season/${season}`;
  logInfo(`Opening season ${season}`, { seasonUrl });
  await page.goto(seasonUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(2500);

  const bodyText = await page.locator("body").innerText().catch(() => "");
  if (bodyText.includes("404")) {
    const seasonBtn = page
      .locator("a, button, div")
      .filter({ hasText: new RegExp(`^\\s*${season}\\s*$`) })
      .first();
    if ((await seasonBtn.count()) > 0) {
      await seasonBtn.click().catch((err) => logWarn("Season button click failed", err?.message || err));
      await page.waitForTimeout(2500);
    }
  }

  const epUrl = `${cleanBase}/season/${season}/episode/${episode}`;
  logInfo(`Opening episode ${episode}`, { epUrl });
  await page.goto(epUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(2500);

  const epBody = await page.locator("body").innerText().catch(() => "");
  if (epBody.includes("404")) {
    const epPad = String(episode).padStart(2, "0");
    const epLoc = page
      .locator("a, div, li")
      .filter({
        hasText: new RegExp(
          `(الحلقة\\s*0?${episode}\\b|episode\\s*0?${episode}\\b|\\b${epPad}\\b)`,
          "i"
        ),
      })
      .first();
    if ((await epLoc.count()) > 0) {
      await epLoc.scrollIntoViewIfNeeded().catch(() => {});
      await epLoc.click().catch((err) => logWarn("Episode element click failed", err?.message || err));
      await page.waitForTimeout(2500);
    }
  }
}

async function goToWatchPage(page) {
  if (page.url().includes("/watch/")) return true;

  const watchLocators = [
    page.locator("a, button").filter({ hasText: /شاهد\s*الآن|مشاهدة|watch/i }),
    page.locator("a[href*='/watch/']"),
  ];

  for (const loc of watchLocators) {
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const el = loc.nth(i);
      try {
        if (!(await el.isVisible())) continue;
        const href = await el.getAttribute("href");
        if (href && href.includes("/watch/")) {
          const watchUrl = new URL(href, page.url()).href;
          logInfo("Navigating directly to watch page", { watchUrl });
          await page.goto(watchUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
          await page.waitForTimeout(3000);
          return page.url().includes("/watch/");
        }

        await el.scrollIntoViewIfNeeded().catch(() => {});
        await el.click();
        for (let j = 0; j < 12; j++) {
          if (page.url().includes("/watch/")) {
            logInfo("Reached watch page", { url: page.url() });
            return true;
          }
          await page.waitForTimeout(500);
        }
      } catch (err) {
        logWarn("Watch locator failed", err?.message || err);
      }
    }
  }

  return page.url().includes("/watch/");
}

async function extractEmbedsFromCurrentPage(page, waitTime = 10) {
  const found = [];
  const seen = new Set();
  const siteHost = new URL(BASE_URL).host;

  const add = (url) => {
    if (typeof url !== "string" || !url.startsWith("http")) return;
    if (!seen.has(url)) {
      seen.add(url);
      found.push(url);
    }
  };

  const onFrameNavigated = (frame) => {
    if (frame !== page.mainFrame()) add(frame.url());
  };
  page.on("framenavigated", onFrameNavigated);

  try {
    await page.waitForTimeout(waitTime * 1000);

    const dom = await page.evaluate(() => {
      const out = [];
      for (const el of document.querySelectorAll(
        "iframe, video source, [data-embed], [data-src], [data-url]"
      )) {
        for (const attr of ["src", "data-src", "data-lazy-src", "data-embed", "data-url"]) {
          const value = el.getAttribute(attr);
          if (value && /^(https?:)?\/\//.test(value)) out.push(value);
        }
      }
      return out;
    });

    for (const url of dom) {
      add(new URL(url, page.url()).href);
    }

    for (const frame of page.frames()) {
      if (frame !== page.mainFrame()) add(frame.url());
    }

    found.sort((a, b) => {
      const aHost = new URL(a).host;
      const bHost = new URL(b).host;
      return Number(aHost === siteHost) - Number(bHost === siteHost);
    });

    return found;
  } finally {
    page.off("framenavigated", onFrameNavigated);
  }
}

async function extractSingleEmbed(page, waitTime = 10) {
  const embeds = await extractEmbedsFromCurrentPage(page, waitTime);
  return embeds.length ? embeds[0] : null;
}

async function extractEmbedJob({ title, year = "", season = null, episode = null }) {
  const preferSeries = season !== null || episode !== null;
  let browser;

  // Netlify's serverless Chromium binary is supplied by @sparticuz/chromium.
  browser = await playwrightChromium.launch({
    args: chromium.args,
    executablePath: await chromium.executablePath(),
    headless: true,
  });

  try {
    const context = await browser.newContext({ userAgent: UA });
    const page = await context.newPage();

    page.on("pageerror", (err) => {
      logWarn("Page error", err?.message || err);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        logWarn("Console error", msg.text());
      }
    });

    const results = await fetchSearchResultsViaUI(page, title);
    if (!results.length) {
      return { ok: false, error: "no_search_results", embed_url: null };
    }

    logInfo(`Found ${results.length} search results`, {
      sample: results.slice(0, 8).map((r) => ({
        id: r.id,
        type: r.type,
        is_series: r.is_series,
        year: r.year,
        original_title: r.original_title,
        name: r.name,
      })),
    });

    const chosen = pickBestResult(results, title, year, preferSeries);
    if (!chosen || !chosen.id) {
      return { ok: false, error: "no_matching_title", embed_url: null };
    }

    const itemId = chosen.id;
    const seriesDetected = isSeriesItem(chosen, preferSeries);
    const slug = buildSlug(chosen, seriesDetected);
    let titleUrl = slug
      ? `${BASE_URL}/titles/${itemId}/${slug}`
      : `${BASE_URL}/titles/${itemId}`;

    logInfo("Selected matching title", {
      title: chosen.original_title || chosen.name,
      year: chosen.year,
      titleUrl,
    });

    await page.goto(titleUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(2000);

    const bodyText = await page.locator("body").innerText().catch(() => "");
    if (bodyText.includes("404") || !page.url().includes("/titles/")) {
      logWarn("Direct title URL returned 404 or redirected, trying UI search selection");
      await page.goto(BASE_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.waitForTimeout(2000);
      await clickSearchIconAndType(page, title);
      await page.waitForTimeout(3000);
      const candidate = page
        .locator("a, div[role='button'], li")
        .filter({ hasText: chosen.original_title || title })
        .first();
      if ((await candidate.count()) > 0) {
        await candidate.click().catch((err) => logWarn("Candidate click failed", err?.message || err));
        await page.waitForTimeout(3000);
      }
      titleUrl = page.url().replace(/\/+$/, "");
    }

    if (!page.url().includes("/titles/")) {
      return {
        ok: false,
        error: "title_page_not_found",
        watch_url: null,
        embed_url: null,
      };
    }

    if (seriesDetected) {
      const seasonNumber = season ?? 1;
      const episodeNumber = episode ?? 1;
      await openSeasonAndEpisode(page, titleUrl.replace(/\/+$/, ""), seasonNumber, episodeNumber);
    }

    const enteredWatch = await goToWatchPage(page);
    if (!enteredWatch) {
      logWarn("Could not confirm /watch/ URL, attempting embed extraction on current page", {
        currentUrl: page.url(),
      });
    }

    const watchUrl = page.url();
    const embedUrl = await extractSingleEmbed(page, 10);
    if (!embedUrl) {
      return {
        ok: false,
        error: "embed_not_found",
        watch_url: watchUrl || null,
        embed_url: null,
      };
    }

    return {
      ok: true,
      title: chosen.original_title || chosen.name || title,
      year: chosen.year ?? null,
      season: seriesDetected ? (season ?? 1) : null,
      episode: seriesDetected ? (episode ?? 1) : null,
      watch_url: watchUrl,
      embed_url: embedUrl,
      cached: false,
    };
  } finally {
    if (browser) {
      await browser.close().catch((err) => logWarn("Browser close error", err?.message || err));
    }
  }
}

function response(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify(body),
  };
}

export const handler = async (event) => {
  if (event.httpMethod === "OPTIONS") return response(204, {});
  if (event.path?.endsWith("/health")) return response(200, { status: "ok" });
  if (event.httpMethod !== "GET") {
    return response(405, { ok: false, error: "method_not_allowed" });
  }

  const params = event.queryStringParameters || {};
  const title = String(params.title || "").trim();
  const year = String(params.year || "").trim();
  const season = params.season ? Number(params.season) : null;
  const episode = params.episode ? Number(params.episode) : null;

  if (!title) return response(400, { ok: false, error: "title_required" });
  if (season !== null && (!Number.isInteger(season) || season < 1)) {
    return response(400, { ok: false, error: "invalid_season" });
  }
  if (episode !== null && (!Number.isInteger(episode) || episode < 1)) {
    return response(400, { ok: false, error: "invalid_episode" });
  }

  const key = makeCacheKey(title, year, season, episode);
  const cached = getCached(key);
  if (cached) return response(200, cached);

  // Serialize browser launches within a warm function instance to reduce RAM pressure.
  const run = browserQueue.then(() => extractEmbedJob({ title, year, season, episode }));
  browserQueue = run.catch(() => {});
  try {
    const result = await run;
    setCached(key, result);
    return response(200, result);
  } catch (error) {
    logWarn("Unhandled handler error", error?.message || error);
    return response(500, {
      ok: false,
      error: String(error?.message || error || "internal_error"),
      embed_url: null,
    });
  }
};
