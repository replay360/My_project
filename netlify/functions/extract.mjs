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

function extractYearFromText(text = "") {
  const normalized = String(text).replace(/[٠-٩]/g, (d) => EN_DIGITS[AR_DIGITS.indexOf(d)]);
  const matches = normalized.match(/\b(19\d{2}|20\d{2})\b/g);
  if (!matches || !matches.length) return null;
  return Number(matches[matches.length - 1]);
}

function pickBestResult(results, title, year = "", preferSeries = false) {
  if (!Array.isArray(results) || !results.length) return null;

  const targetNorm = norm(title);
  const targetTokens = cleanTokens(title, year);
  const targetYear = /^\d{4}$/.test(String(year || "").trim()) ? Number(String(year).trim()) : null;

  let bestItem = null;
  let bestScore = -1e9;

  for (const item of results) {
    if (!item || (!item.url && !item.id)) continue;

    const isSeries =
      Boolean(item.is_series) ||
      ["series", "tv", "show", "mslsl"].includes(String(item.type || "").toLowerCase()) ||
      /(\bmslsl\b|مسلسل|\/series\/|\/season\/)/i.test(`${item.url || ""} ${item.name || ""} ${item.original_title || ""}`);

    if (preferSeries && !isSeries) continue;
    if (!preferSeries && isSeries && targetTokens.length > 0) {
      // Allow slight penalty instead of hard drop only if movie wasn't matched, otherwise prefer movies
      // Keep strict separation when both movie and series exist by giving strong penalty
    }

    const orig = norm(item.original_title || "");
    const name = norm(item.name || "");
    const urlNorm = norm(item.url || "");
    const combined = ` ${orig} ${name} ${urlNorm} `.trim();

    const matchedTokens = targetTokens.filter((w) => combined.includes(` ${w} `));
    if (targetTokens.length && matchedTokens.length === 0) continue;

    let score = matchedTokens.length * 25;
    if (targetTokens.length && matchedTokens.length === targetTokens.length) {
      score += 20;
    }

    if (targetNorm && (orig === targetNorm || name === targetNorm)) {
      score += 65;
    } else if (targetNorm && (orig.includes(targetNorm) || name.includes(targetNorm))) {
      score += 35;
    } else if (targetNorm && urlNorm.includes(targetNorm)) {
      score += 25;
    }

    if (!preferSeries && isSeries) {
      score -= 45;
    }

    const penaltyWords = [
      "making", "behind", "scenes", "documentary", "doc",
      "وثائقي", "كواليس", "اعلان", "إعلان", "trailer", "teaser",
    ];
    const haystackPenalty = ` ${orig} ${name} ${urlNorm} `;
    if (penaltyWords.some((w) => haystackPenalty.includes(` ${w} `) && !` ${targetNorm} `.includes(` ${w} `))) {
      score -= 45;
    }

    const itemYear =
      item.year !== null && item.year !== undefined && String(item.year).trim() !== ""
        ? Number(String(item.year).replace(/[٠-٩]/g, (d) => EN_DIGITS[AR_DIGITS.indexOf(d)]))
        : extractYearFromText(`${item.name || ""} ${item.original_title || ""} ${item.url || ""}`);

    if (targetYear !== null) {
      if (itemYear === targetYear) {
        score += 55;
      } else if (itemYear !== null) {
        score -= 70;
      } else {
        score -= 15;
      }
    }

    if (item.fully_synced) score += 5;

    if (score > bestScore) {
      bestScore = score;
      bestItem = {
        ...item,
        year: itemYear ?? item.year ?? null,
        is_series: isSeries,
      };
    }
  }

  return bestItem;
}

function buildSlug(item, isSeries = false) {
  const name = String(item.name || "").trim().toLowerCase();
  const orig = String(item.original_title || "").trim().toLowerCase();
  const year = String(item.year || "").trim();
  const replacements = {
    "فيلم": "fylm",
    "مسلسل": "mslsl",
    "مترجم": "mtrjm",
    "مترجمة": "mtrjm",
    "مدبلج": "mdblj",
  };
  let temp = name;
  for (const [ar, en] of Object.entries(replacements)) {
    temp = temp.replace(new RegExp(`(^|[^\\p{L}\\p{N}_])${ar}(?=$|[^\\p{L}\\p{N}_])`, "gu"), (_match, prefix) => `${prefix}${en}`);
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
        } catch {}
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
            await page.waitForTimeout(500);
            box = await getVisibleInput();
            if (box) break;
          }
        } catch {}
      }
      if (box) break;
    }
  }

  if (!box) {
    await page.keyboard.press("/");
    await page.waitForTimeout(500);
    box = await getVisibleInput();
  }
  if (!box) return false;

  await box.click();
  await box.fill("");
  await box.type(title, { delay: 60 });
  await box.press("Enter").catch(() => {});
  return true;
}

async function parseSearchDomResults(page, baseUrl) {
  return page.evaluate((originBase) => {
    const anchors = Array.from(document.querySelectorAll("a[href*='/titles/']"));
    const seenUrls = new Set();
    const items = [];

    for (const a of anchors) {
      const rawHref = a.getAttribute("href");
      if (!rawHref) continue;

      let fullUrl = "";
      try {
        fullUrl = new URL(rawHref, originBase).href;
      } catch {
        continue;
      }

      if (!fullUrl.includes("/titles/")) continue;
      if (seenUrls.has(fullUrl)) continue;
      seenUrls.add(fullUrl);

      const card =
        a.closest("article, li, .movie, .film, .series, .card, .item, [class*='card'], [class*='item'], [class*='post'], [class*='movie']") ||
        a.parentElement ||
        a;

      const img = card.querySelector("img") || a.querySelector("img");
      const titleEl = card.querySelector("h1, h2, h3, h4, .title, [class*='title'], [class*='name']");

      const attrTitle =
        a.getAttribute("title") ||
        a.getAttribute("aria-label") ||
        img?.getAttribute("alt") ||
        img?.getAttribute("title") ||
        "";

      const headingText = titleEl ? (titleEl.textContent || "").trim() : "";
      const linkText = (a.textContent || "").trim();
      const cardText = (card.textContent || "").replace(/\s+/g, " ").trim();

      const chosenName = (headingText || attrTitle || linkText || cardText).replace(/\s+/g, " ").trim();
      if (!chosenName) continue;

      const pathname = new URL(fullUrl).pathname;
      const idMatch = pathname.match(/\/titles\/(\d+)/);
      const id = idMatch ? idMatch[1] : null;

      const yearMatch = `${chosenName} ${cardText} ${pathname}`.match(/\b(19\d{2}|20\d{2})\b/);
      const year = yearMatch ? Number(yearMatch[1]) : null;

      const isSeries =
        /(\bmslsl\b|مسلسل|\/series\/|\/season\/)/i.test(`${pathname} ${chosenName} ${cardText}`);

      items.push({
        id,
        url: fullUrl,
        name: chosenName,
        original_title: attrTitle || chosenName,
        year,
        is_series: isSeries,
        type: isSeries ? "series" : "movie",
      });
    }

    return items;
  }, baseUrl);
}

async function waitForTitleLinks(page, timeoutMs = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const count = await page.locator("a[href*='/titles/']").count();
      if (count > 0) return true;
      const bodyLen = await page.evaluate(() => (document.body?.innerText || "").trim().length);
      if (bodyLen > 120 && page.url().includes("/search/")) {
        // Give dynamic rendering a brief moment to populate cards
        await page.waitForTimeout(800);
        const afterCount = await page.locator("a[href*='/titles/']").count();
        if (afterCount > 0) return true;
      }
    } catch {}
    await page.waitForTimeout(400);
  }
  return (await page.locator("a[href*='/titles/']").count().catch(() => 0)) > 0;
}

async function fetchSearchResultsViaUI(page, title) {
  const searchUrl = `${BASE_URL}/search/${encodeURIComponent(title)}`;
  logInfo("Navigating directly to search results page", { searchUrl });

  try {
    await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
  } catch (err) {
    logWarn("Direct /search/ navigation failed or timed out, trying home search fallback", err?.message || err);
    await page.goto(BASE_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    const typed = await clickSearchIconAndType(page, title);
    if (!typed) return [];
    await page.waitForLoadState("domcontentloaded", { timeout: 20000 }).catch(() => {});
  }

  await waitForTitleLinks(page, 12000);
  await page.waitForTimeout(800);

  let results = await parseSearchDomResults(page, BASE_URL);
  logInfo("Parsed search results from DOM", { count: results.length, currentUrl: page.url() });

  if (!results.length && !page.url().includes("/search/")) {
    await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
    await waitForTitleLinks(page, 10000);
    results = await parseSearchDomResults(page, BASE_URL);
    logInfo("Retried /search/ DOM extraction", { count: results.length, currentUrl: page.url() });
  }

  return results;
}

async function openSeasonAndEpisode(page, titleBaseUrl, season, episode) {
  const cleanBase = titleBaseUrl.replace(/\/+$/, "");
  await page.goto(`${cleanBase}/season/${season}`, {
    waitUntil: "domcontentloaded", timeout: 30000,
  });
  await page.waitForTimeout(1200);

  const bodyText = await page.locator("body").innerText().catch(() => "");
  if (bodyText.includes("404")) {
    const seasonBtn = page.locator("a, button, div")
      .filter({ hasText: new RegExp(`^\\s*${season}\\s*$`) }).first();
    if (await seasonBtn.count() > 0) {
      await seasonBtn.click().catch(() => {});
      await page.waitForTimeout(1200);
    }
  }

  await page.goto(`${cleanBase}/season/${season}/episode/${episode}`, {
    waitUntil: "domcontentloaded", timeout: 30000,
  });
  await page.waitForTimeout(1200);

  const epBody = await page.locator("body").innerText().catch(() => "");
  if (epBody.includes("404")) {
    const epPad = String(episode).padStart(2, "0");
    const epLoc = page.locator("a, div, li").filter({
      hasText: new RegExp(`(الحلقة\\s*0?${episode}\\b|episode\\s*0?${episode}\\b|\\b${epPad}\\b)`, "i"),
    }).first();
    if (await epLoc.count() > 0) {
      await epLoc.scrollIntoViewIfNeeded().catch(() => {});
      await epLoc.click().catch(() => {});
      await page.waitForTimeout(1200);
    }
  }
}

async function goToWatchPage(page) {
  if (page.url().includes("/watch/")) return true;

  const watchLocators = [
    page.locator("a[href*='/watch/']"),
    page.locator("a, button").filter({ hasText: /شاهد\s*الآن|مشاهدة|watch/i }),
  ];

  for (const loc of watchLocators) {
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < Math.min(count, 8); i++) {
      const el = loc.nth(i);
      try {
        if (!(await el.isVisible())) continue;
        const href = await el.getAttribute("href");
        if (href && href.includes("/watch/")) {
          const watchUrl = new URL(href, page.url()).href;
          logInfo("Navigating to watch URL", { watchUrl });
          await page.goto(watchUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
          await page.waitForTimeout(1500);
          if (page.url().includes("/watch/")) return true;
        }
        await el.scrollIntoViewIfNeeded().catch(() => {});
        await el.click();
        for (let j = 0; j < 12; j++) {
          if (page.url().includes("/watch/")) return true;
          await page.waitForTimeout(400);
        }
      } catch (err) {
        logWarn("Watch locator interaction failed", err?.message || err);
      }
    }
  }

  return page.url().includes("/watch/");
}

async function extractSingleEmbed(page, waitTime = 6) {
  const found = [];
  const seen = new Set();
  const siteHost = new URL(BASE_URL).host;

  const add = (url) => {
    if (typeof url !== "string") return;
    const trimmed = url.trim();
    if (!trimmed) return;
    let resolved = trimmed;
    try {
      resolved = new URL(trimmed, page.url()).href;
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(resolved)) return;
    if (!seen.has(resolved)) {
      seen.add(resolved);
      found.push(resolved);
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
          if (value && /^(https?:)?\/\//.test(value.trim())) {
            out.push(value.trim());
          }
        }
      }
      return out;
    });

    for (const url of dom) add(url);
    for (const frame of page.frames()) {
      if (frame !== page.mainFrame()) add(frame.url());
    }

    if (!found.length) return null;

    found.sort((a, b) => {
      const aIsSite = new URL(a).host === siteHost;
      const bIsSite = new URL(b).host === siteHost;
      return Number(aIsSite) - Number(bIsSite);
    });

    return found[0];
  } finally {
    page.off("framenavigated", onFrameNavigated);
  }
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
        logWarn("Browser console error", msg.text());
      }
    });

    const results = await fetchSearchResultsViaUI(page, title);
    if (!results.length) {
      logInfo("No search results found", { title, year });
      return { ok: false, error: "no_search_results", embed_url: null };
    }

    const chosen = pickBestResult(results, title, year, preferSeries);
    if (!chosen || (!chosen.url && !chosen.id)) {
      logInfo("No matching result after filtering/scoring", { title, year, totalResults: results.length });
      return { ok: false, error: "no_matching_title", embed_url: null };
    }

    const isSeries = Boolean(chosen.is_series) || preferSeries;
    const slug = buildSlug(chosen, isSeries);
    let titleUrl = chosen.url
      ? new URL(chosen.url, BASE_URL).href
      : slug
        ? `${BASE_URL}/titles/${chosen.id}/${slug}`
        : `${BASE_URL}/titles/${chosen.id}`;

    logInfo("Opening title details page", { titleUrl, chosenName: chosen.name, chosenYear: chosen.year });
    await page.goto(titleUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(1200);

    const bodyText = await page.locator("body").innerText().catch(() => "");
    if (bodyText.includes("404") || !page.url().includes("/titles/")) {
      logWarn("Title page returned 404 or redirected away from /titles/", { currentUrl: page.url() });
      return {
        ok: false,
        error: "title_page_not_found",
        watch_url: null,
        embed_url: null,
      };
    }

    titleUrl = page.url().replace(/\/+$/, "");

    if (isSeries) {
      const seasonNumber = season ?? 1;
      const episodeNumber = episode ?? 1;
      await openSeasonAndEpisode(page, titleUrl, seasonNumber, episodeNumber);
    }

    const reachedWatch = await goToWatchPage(page);
    if (!reachedWatch || !page.url().includes("/watch/")) {
      logWarn("Failed to reach watch page", { currentUrl: page.url() });
      return {
        ok: false,
        error: "watch_page_failed",
        watch_url: page.url() || null,
        embed_url: null,
      };
    }

    const watchUrl = page.url();
    const embedUrl = await extractSingleEmbed(page, 6);
    if (!embedUrl) {
      logWarn("Embed URL not found on watch page", { watchUrl });
      return {
        ok: false,
        error: "embed_not_found",
        watch_url: watchUrl,
        embed_url: null,
      };
    }

    return {
      ok: true,
      title: chosen.original_title || chosen.name || title,
      year: chosen.year ?? null,
      season: isSeries ? (season ?? 1) : null,
      episode: isSeries ? (episode ?? 1) : null,
      watch_url: watchUrl,
      embed_url: embedUrl,
      cached: false,
    };
  } finally {
    if (browser) await browser.close().catch((err) => logWarn("Browser close error", err?.message || err));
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
