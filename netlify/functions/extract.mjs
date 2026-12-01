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

// ---------------------------------------------------------------------------
// Diagnostics configuration
// - Failure responses include a "diagnostics" object (set DIAG_ON_FAILURE=0 to disable).
// - Add ?debug=1 to the request to get diagnostics on every response AND to run an
//   extra diagnostic-only probe that replicates the old Python flow
//   (homepage -> type in search box -> capture the search JSON response).
// - Nothing sensitive is recorded: no cookies, no request/response headers except a small
//   whitelist (server, content-type, cf-mitigated, retry-after, cf-ray present yes/no),
//   and URL query values / long token-like path segments are redacted.
// ---------------------------------------------------------------------------
const DIAG_ON_FAILURE = process.env.DIAG_ON_FAILURE !== "0";
const DIAG_SAFE_PARAMS = new Set(["loader", "_data", "q", "s", "query", "title", "page"]);
const SEARCH_URL_RE = /loader=searchPage|\/search\//i;
const NON_BODY_TYPES = new Set(["script", "stylesheet", "image", "font", "media"]);
const BLOCK_RE =
  /just a moment|checking your browser|verify(ing)? (that )?you are (a )?human|attention required|access denied|captcha|cloudflare|ddos protection|are you a robot|security check|enable javascript and cookies|request blocked|you have been blocked|error 10\d\d|403 forbidden|too many requests|لحظة واحدة|التحقق من/i;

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

// ----------------------------- Diagnostics helpers -----------------------------

function shortError(err) {
  return String(err?.message || err || "unknown").split("\n")[0].slice(0, 200);
}

function sanitizeUrl(raw) {
  try {
    const u = new URL(raw);
    const path = u.pathname
      .split("/")
      .map((seg) => {
        let s = seg;
        try {
          s = decodeURIComponent(seg);
        } catch {}
        return /^[A-Za-z0-9_-]{24,}$/.test(s) ? "<redacted>" : seg;
      })
      .join("/");
    const params = [];
    for (const [k, v] of u.searchParams) {
      const keep = DIAG_SAFE_PARAMS.has(k.toLowerCase()) && v.length <= 80;
      params.push(`${k}=${keep ? v : "<redacted>"}`);
    }
    return `${u.origin}${path}${params.length ? `?${params.join("&")}` : ""}`.slice(0, 240);
  } catch {
    return "<unparsable-url>";
  }
}

function pickSafeHeaders(resp) {
  if (!resp) return {};
  let h = {};
  try {
    h = resp.headers() || {};
  } catch {}
  return {
    server: h["server"] || null,
    content_type: h["content-type"] || null,
    cf_mitigated: h["cf-mitigated"] || null,
    has_cf_ray: Boolean(h["cf-ray"]),
    retry_after: h["retry-after"] || null,
  };
}

function createDiagnostics(debug) {
  return {
    debug: Boolean(debug),
    started_at: Date.now(),
    env: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      aws_lambda: Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME),
      aws_region: process.env.AWS_REGION || null,
      base_host: (() => {
        try {
          return new URL(BASE_URL).host;
        } catch {
          return null;
        }
      })(),
      chrome_version: null,
    },
    stages: [],
    snapshots: [],
    dom_counts: [],
    search_json: [],
    net: {
      total_requests: 0,
      failed_requests: 0,
      by_status: {},
      by_type: {},
      notable: [],
      notable_dropped: 0,
      failures: [],
    },
    probe: null,
  };
}

// Logs each stage immediately so that, even if the function is killed by a timeout,
// the Netlify function log still shows the last stage that was reached.
function diagStage(diag, stage, data = {}) {
  if (!diag) return;
  const entry = { t_ms: Date.now() - diag.started_at, stage, ...data };
  if (diag.stages.length < 80) diag.stages.push(entry);
  logInfo(`stage:${stage}`, JSON.stringify(entry));
}

async function gotoWithDiag(page, url, options, diag, label) {
  const started = Date.now();
  try {
    const resp = await page.goto(url, options);
    diagStage(diag, "goto", {
      label,
      url: sanitizeUrl(url),
      final_url: sanitizeUrl(page.url()),
      status: resp ? resp.status() : null,
      elapsed_ms: Date.now() - started,
      ...pickSafeHeaders(resp),
    });
    return resp;
  } catch (err) {
    diagStage(diag, "goto_failed", {
      label,
      url: sanitizeUrl(url),
      elapsed_ms: Date.now() - started,
      error: shortError(err),
    });
    throw err;
  }
}

function summarizeSearchPayload(text) {
  const raw = typeof text === "string" ? text : "";
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { is_json: false, length: raw.length };
  }
  const results = data && typeof data === "object" && Array.isArray(data.results) ? data.results : null;
  return {
    is_json: true,
    length: raw.length,
    top_level_keys: data && typeof data === "object" ? Object.keys(data).slice(0, 15) : null,
    results_count: results ? results.length : null,
    sample: results
      ? results.slice(0, 3).map((r) => ({
          id: r?.id ?? null,
          year: r?.year ?? null,
          type: r?.type ?? null,
          is_series: r?.is_series ?? null,
          name: String(r?.name ?? "").slice(0, 80),
          original_title: String(r?.original_title ?? "").slice(0, 80),
        }))
      : null,
  };
}

function attachNetworkDiagnostics(page, diag, label) {
  page.on("request", () => {
    diag.net.total_requests += 1;
  });

  page.on("requestfailed", (req) => {
    diag.net.failed_requests += 1;
    if (diag.net.failures.length < 15) {
      diag.net.failures.push({
        label,
        url: sanitizeUrl(req.url()),
        type: req.resourceType(),
        error: req.failure()?.errorText || "unknown",
      });
    }
  });

  page.on("response", async (resp) => {
    try {
      const req = resp.request();
      const type = req.resourceType();
      const status = resp.status();
      const url = resp.url();

      diag.net.by_status[status] = (diag.net.by_status[status] || 0) + 1;
      diag.net.by_type[type] = (diag.net.by_type[type] || 0) + 1;

      const isSearchish = SEARCH_URL_RE.test(url);
      const notable =
        type === "document" || type === "xhr" || type === "fetch" || status >= 400 || isSearchish;
      if (!notable) return;

      const entry = {
        label,
        status,
        type,
        url: sanitizeUrl(url),
        redirected: Boolean(req.redirectedFrom()),
        ...(type === "document" ? pickSafeHeaders(resp) : {}),
      };

      if (isSearchish && status === 200 && !NON_BODY_TYPES.has(type)) {
        try {
          const text = await resp.text();
          const summary = summarizeSearchPayload(text);
          entry.body = summary;
          if (summary.is_json && diag.search_json.length < 10) {
            diag.search_json.push({ label, url: entry.url, type, ...summary });
          }
        } catch (err) {
          entry.body_error = shortError(err);
        }
      }

      if (diag.net.notable.length < 40) {
        diag.net.notable.push(entry);
      } else {
        diag.net.notable_dropped += 1;
      }
    } catch {}
  });
}

function classifySnapshot(snap) {
  const text = `${snap.title || ""} ${snap.text_head || ""}`;
  if (snap.has_challenge_element || BLOCK_RE.test(text)) return "protection_or_block_page";
  if ((snap.text_length ?? 0) < 40 && (snap.html_length ?? 0) < 2000) return "empty_or_unrendered_page";
  if (/\b404\b|not found|الصفحة غير موجودة/i.test(`${snap.title || ""} ${String(snap.text_head || "").slice(0, 200)}`)) {
    return "not_found_page";
  }
  if ((snap.counts?.title_links ?? 0) > 0) return "normal_with_title_links";
  return "page_loaded_without_title_links";
}

async function snapshotPage(page, label, diag) {
  if (!diag) return null;
  const snap = { label, t_ms: Date.now() - diag.started_at, url: sanitizeUrl(page.url()) };

  try {
    snap.title = String(await page.title()).replace(/\s+/g, " ").slice(0, 120);
  } catch (err) {
    snap.title_error = shortError(err);
  }

  try {
    const info = await page.evaluate(() => {
      const text = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
      const safePath = (href) => {
        try {
          const u = new URL(href, location.href);
          return u.pathname.replace(/[A-Za-z0-9_-]{24,}/g, "<redacted>").slice(0, 120);
        } catch {
          return null;
        }
      };
      const anchors = Array.from(document.querySelectorAll("a[href]"));
      const seen = new Set();
      const sample = [];
      for (const a of anchors) {
        const p = safePath(a.getAttribute("href"));
        if (p && !seen.has(p)) {
          seen.add(p);
          sample.push(p);
          if (sample.length >= 10) break;
        }
      }
      const inputs = Array.from(document.querySelectorAll("input"));
      const visibleInputs = inputs.filter((el) => el.getClientRects().length > 0);
      return {
        ready_state: document.readyState,
        text_length: text.length,
        html_length: document.documentElement ? document.documentElement.outerHTML.length : 0,
        text_head: text.slice(0, 600),
        counts: {
          anchors: anchors.length,
          title_links: document.querySelectorAll("a[href*='/titles/']").length,
          watch_links: document.querySelectorAll("a[href*='/watch/']").length,
          inputs: inputs.length,
          visible_inputs: visibleInputs.length,
          buttons: document.querySelectorAll("button").length,
          iframes: document.querySelectorAll("iframe").length,
          scripts: document.querySelectorAll("script").length,
        },
        visible_inputs_info: visibleInputs.slice(0, 5).map((el) => ({
          type: el.getAttribute("type"),
          name: el.getAttribute("name"),
          id: el.getAttribute("id"),
          placeholder: (el.getAttribute("placeholder") || "").slice(0, 40),
        })),
        anchor_path_sample: sample,
        has_challenge_element: Boolean(
          document.querySelector(
            "#challenge-form, #cf-challenge-running, .cf-browser-verification, " +
              "iframe[src*='challenges.cloudflare.com'], iframe[src*='captcha' i], " +
              "[id*='turnstile' i], .g-recaptcha, .h-captcha"
          )
        ),
        navigator: {
          webdriver: navigator.webdriver === true,
          user_agent: navigator.userAgent,
          languages: (navigator.languages || []).length,
          plugins: navigator.plugins ? navigator.plugins.length : null,
        },
      };
    });
    Object.assign(snap, info);
  } catch (err) {
    snap.evaluate_error = shortError(err);
  }

  snap.classification = classifySnapshot(snap);
  snap.text_sample = String(snap.text_head || "").slice(0, 200);
  delete snap.text_head;

  if (diag.snapshots.length < 12) diag.snapshots.push(snap);
  diagStage(diag, "snapshot", {
    label,
    classification: snap.classification,
    title: snap.title,
    title_links: snap.counts?.title_links ?? null,
    visible_inputs: snap.counts?.visible_inputs ?? null,
    text_length: snap.text_length ?? null,
  });
  return snap;
}

// Diagnostic-only probe (runs only with ?debug=1 when the normal flow found nothing).
// It replicates the old Python flow: open home page -> type in search box -> capture the
// search JSON response (loader=searchPage or /search/ ... with a "results" array).
// Its results are reported in diagnostics only; they are NOT used to produce the answer.
async function runSearchProbe(context, title, diag) {
  const probe = { ran: true };
  let captured = null;
  let page = null;

  const onResp = async (resp) => {
    try {
      const url = resp.url();
      if (!url.includes("loader=searchPage") && !url.includes("/search/")) return;
      if (resp.status() !== 200) {
        probe.matching_non_200 = (probe.matching_non_200 || 0) + 1;
        return;
      }
      if (NON_BODY_TYPES.has(resp.request().resourceType())) return;
      const txt = await resp.text();
      let data;
      try {
        data = JSON.parse(txt);
      } catch {
        probe.matching_non_json = (probe.matching_non_json || 0) + 1;
        return;
      }
      if (data && typeof data === "object" && Array.isArray(data.results) && data.results.length) {
        captured = data.results;
        probe.json_url = sanitizeUrl(url);
        probe.json_summary = summarizeSearchPayload(txt);
      }
    } catch {}
  };

  try {
    diagStage(diag, "probe_start");
    page = await context.newPage();
    attachNetworkDiagnostics(page, diag, "probe");
    page.on("response", onResp);

    await gotoWithDiag(page, BASE_URL, { waitUntil: "domcontentloaded", timeout: 30000 }, diag, "probe_home");
    await page.waitForTimeout(3000);
    await snapshotPage(page, "probe_home", diag);

    const typed = await clickSearchIconAndType(page, title, diag, { pressEnter: false, label: "probe" });
    probe.typed = typed;

    if (typed) {
      for (let i = 0; i < 16 && !captured; i++) {
        await page.waitForTimeout(500);
      }
    }

    probe.json_captured = Boolean(captured);
    probe.json_results_count = captured ? captured.length : 0;
    await snapshotPage(page, "probe_after_typing", diag);
  } catch (err) {
    probe.error = shortError(err);
    diagStage(diag, "probe_error", { error: probe.error });
  } finally {
    if (page) {
      page.off("response", onResp);
      await page.close().catch(() => {});
    }
  }

  diagStage(diag, "probe_done", {
    typed: probe.typed ?? null,
    json_captured: probe.json_captured ?? false,
    json_results_count: probe.json_results_count ?? 0,
  });
  return probe;
}

function buildHints(diag) {
  const hints = [];

  for (const s of diag.stages) {
    if (s.stage === "goto" && typeof s.status === "number" && s.status >= 400) {
      hints.push(
        `${s.label}: HTTP ${s.status} (server=${s.server || "?"}, cf_mitigated=${s.cf_mitigated || "no"}, cf_ray=${s.has_cf_ray ? "yes" : "no"}) - the site rejected or challenged this request from the serverless environment.`
      );
    }
    if (s.stage === "goto_failed") {
      hints.push(`${s.label}: navigation failed (${s.error}).`);
    }
    if (s.stage === "search_box" && s.input_selector === null && s.typed === false) {
      hints.push(`${s.label}: no visible search input was found on the page.`);
    }
  }

  const blocked = diag.snapshots.filter((s) => s.classification === "protection_or_block_page");
  if (blocked.length) {
    hints.push(
      `Protection/challenge page detected at: ${blocked.map((s) => s.label).join(", ")} - possibly the Netlify (datacenter) IP and/or the headless browser fingerprint is being challenged.`
    );
  }

  const unrendered = diag.snapshots.filter((s) => s.classification === "empty_or_unrendered_page");
  if (unrendered.length) {
    hints.push(`Nearly empty page at: ${unrendered.map((s) => s.label).join(", ")} - the page may not have rendered (JS blocked, timeout or redirect).`);
  }

  const domTotal = diag.dom_counts.reduce((sum, d) => sum + (d.count || 0), 0);
  const jsonWithResults = diag.search_json.filter((j) => j.label === "main" && (j.results_count || 0) > 0);
  if (domTotal === 0 && jsonWithResults.length) {
    hints.push(
      "A search JSON response with results WAS seen on the network, but the DOM parser found no /titles/ links - likely a parser/selector mismatch, not a block."
    );
  }

  const probe = diag.probe;
  if (probe) {
    if (probe.json_captured && domTotal === 0) {
      hints.push(
        `The Python-style flow (home page -> type -> capture JSON) returned ${probe.json_results_count} result(s) in this environment while the direct /search/ DOM scrape returned 0 - the JS search step differs from the working Python flow, and the site is not fully blocking this environment.`
      );
    } else if (!probe.json_captured && blocked.length) {
      hints.push("The Python-style probe also failed while a protection page was detected - consistent with environment-level blocking.");
    } else if (!probe.json_captured && !blocked.length) {
      hints.push(
        "Neither the DOM scrape nor the Python-style JSON capture produced results although pages did not look like block pages - check the 'search_box' stage and 'network.notable' for the search request."
      );
    }
  }

  if (!hints.length) {
    hints.push("No obvious cause detected automatically - inspect 'stages', 'snapshots' and 'network.notable'. Re-run with ?debug=1 to include the Python-style probe.");
  }
  return hints;
}

function finalizeDiagnostics(diag) {
  return {
    elapsed_ms: Date.now() - diag.started_at,
    env: diag.env,
    stages: diag.stages,
    snapshots: diag.snapshots,
    dom_counts: diag.dom_counts,
    search_json: diag.search_json,
    network: diag.net,
    probe: diag.probe,
    hints: buildHints(diag),
  };
}

// ------------------------------ Original logic ------------------------------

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
    // Never cache diagnostics (they are per-run and only present with ?debug=1).
    const { diagnostics: _diagnostics, ...clean } = payload;
    cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, payload: { ...clean } });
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

// `diag` and `options` are optional and only add tracing; behaviour is unchanged
// (options.pressEnter defaults to true, exactly as before).
async function clickSearchIconAndType(page, title, diag = null, { pressEnter = true, label = "search" } = {}) {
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

  const trace = {
    label,
    input_found_initially: false,
    input_selector: null,
    icon_clicked: null,
    slash_fallback_used: false,
    typed: false,
    pressed_enter: false,
  };

  async function getVisibleInput() {
    for (const selector of inputSelectors) {
      const loc = page.locator(selector);
      const count = await loc.count();
      for (let i = 0; i < Math.min(count, 5); i++) {
        const item = loc.nth(i);
        try {
          if (await item.isVisible()) {
            trace.input_selector = selector;
            return item;
          }
        } catch {}
      }
    }
    return null;
  }

  let box = await getVisibleInput();
  trace.input_found_initially = Boolean(box);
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
            if (box) {
              trace.icon_clicked = selector;
              break;
            }
          }
        } catch {}
      }
      if (box) break;
    }
  }

  if (!box) {
    trace.slash_fallback_used = true;
    await page.keyboard.press("/");
    await page.waitForTimeout(500);
    box = await getVisibleInput();
  }
  if (!box) {
    diagStage(diag, "search_box", trace);
    return false;
  }

  await box.click();
  await box.fill("");
  await box.type(title, { delay: 60 });
  trace.typed = true;
  if (pressEnter) {
    await box.press("Enter").catch(() => {});
    trace.pressed_enter = true;
  }
  diagStage(diag, "search_box", trace);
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

async function fetchSearchResultsViaUI(page, title, diag = null) {
  const searchUrl = `${BASE_URL}/search/${encodeURIComponent(title)}`;
  logInfo("Navigating directly to search results page", { searchUrl });

  try {
    await gotoWithDiag(page, searchUrl, { waitUntil: "domcontentloaded", timeout: 30000 }, diag, "direct_search");
  } catch (err) {
    logWarn("Direct /search/ navigation failed or timed out, trying home search fallback", err?.message || err);
    await gotoWithDiag(page, BASE_URL, { waitUntil: "domcontentloaded", timeout: 30000 }, diag, "home_fallback");
    await snapshotPage(page, "home_fallback_loaded", diag);
    const typed = await clickSearchIconAndType(page, title, diag, { label: "home_fallback" });
    if (!typed) return [];
    await page.waitForLoadState("domcontentloaded", { timeout: 20000 }).catch(() => {});
  }

  await snapshotPage(page, "search_page_initial", diag);

  const waitStarted = Date.now();
  const linksFound = await waitForTitleLinks(page, 12000);
  diagStage(diag, "wait_title_links", { found: linksFound, waited_ms: Date.now() - waitStarted });
  await page.waitForTimeout(800);

  let results = await parseSearchDomResults(page, BASE_URL);
  logInfo("Parsed search results from DOM", { count: results.length, currentUrl: page.url() });
  if (diag) {
    diag.dom_counts.push({ label: "after_wait", count: results.length, url: sanitizeUrl(page.url()) });
  }
  await snapshotPage(page, "search_page_final", diag);

  if (!results.length && !page.url().includes("/search/")) {
    await gotoWithDiag(page, searchUrl, { waitUntil: "domcontentloaded", timeout: 30000 }, diag, "search_retry").catch(() => {});
    await waitForTitleLinks(page, 10000);
    results = await parseSearchDomResults(page, BASE_URL);
    logInfo("Retried /search/ DOM extraction", { count: results.length, currentUrl: page.url() });
    if (diag) {
      diag.dom_counts.push({ label: "after_retry", count: results.length, url: sanitizeUrl(page.url()) });
    }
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

async function extractEmbedJob({ title, year = "", season = null, episode = null, debug = false }) {
  const preferSeries = season !== null || episode !== null;
  let browser;

  const diag = createDiagnostics(debug);
  // Attaches diagnostics to a result: always on failures (unless DIAG_ON_FAILURE=0),
  // on every result when ?debug=1.
  const finish = (result) => {
    const d = finalizeDiagnostics(diag);
    if (!result.ok || debug) {
      logInfo("diagnostics", JSON.stringify(d));
    }
    if (debug || (!result.ok && DIAG_ON_FAILURE)) {
      return { ...result, diagnostics: d };
    }
    return result;
  };

  diagStage(diag, "launch_browser");
  // Netlify's serverless Chromium binary is supplied by @sparticuz/chromium.
  browser = await playwrightChromium.launch({
    args: chromium.args,
    executablePath: await chromium.executablePath(),
    headless: true,
  });
  try {
    diag.env.chrome_version = browser.version();
  } catch {}
  diagStage(diag, "browser_launched", { chrome_version: diag.env.chrome_version });

  try {
    const context = await browser.newContext({ userAgent: UA });
    const page = await context.newPage();

    attachNetworkDiagnostics(page, diag, "main");

    page.on("pageerror", (err) => {
      logWarn("Page error", String(err?.message || err).slice(0, 300));
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        logWarn("Browser console error", String(msg.text()).slice(0, 300));
      }
    });

    const results = await fetchSearchResultsViaUI(page, title, diag);
    if (!results.length) {
      logInfo("No search results found", { title, year });
      diagStage(diag, "no_search_results", { dom_result_count: 0 });
      await snapshotPage(page, "final_no_results", diag);
      if (debug) {
        diag.probe = await runSearchProbe(context, title, diag);
      }
      return finish({ ok: false, error: "no_search_results", embed_url: null });
    }
    diagStage(diag, "search_results_ok", { count: results.length });

    const chosen = pickBestResult(results, title, year, preferSeries);
    if (!chosen || (!chosen.url && !chosen.id)) {
      logInfo("No matching result after filtering/scoring", { title, year, totalResults: results.length });
      diagStage(diag, "no_matching_title", { total_results: results.length });
      return finish({ ok: false, error: "no_matching_title", embed_url: null });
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
      diagStage(diag, "title_page_not_found", { url: sanitizeUrl(page.url()) });
      return finish({
        ok: false,
        error: "title_page_not_found",
        watch_url: null,
        embed_url: null,
      });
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
      diagStage(diag, "watch_page_failed", { url: sanitizeUrl(page.url()) });
      return finish({
        ok: false,
        error: "watch_page_failed",
        watch_url: page.url() || null,
        embed_url: null,
      });
    }

    const watchUrl = page.url();
    const embedUrl = await extractSingleEmbed(page, 6);
    if (!embedUrl) {
      logWarn("Embed URL not found on watch page", { watchUrl });
      diagStage(diag, "embed_not_found", { url: sanitizeUrl(watchUrl) });
      return finish({
        ok: false,
        error: "embed_not_found",
        watch_url: watchUrl,
        embed_url: null,
      });
    }

    return finish({
      ok: true,
      title: chosen.original_title || chosen.name || title,
      year: chosen.year ?? null,
      season: isSeries ? (season ?? 1) : null,
      episode: isSeries ? (episode ?? 1) : null,
      watch_url: watchUrl,
      embed_url: embedUrl,
      cached: false,
    });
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
  const debug = ["1", "true", "yes"].includes(String(params.debug || "").toLowerCase());

  if (!title) return response(400, { ok: false, error: "title_required" });
  if (season !== null && (!Number.isInteger(season) || season < 1)) {
    return response(400, { ok: false, error: "invalid_season" });
  }
  if (episode !== null && (!Number.isInteger(episode) || episode < 1)) {
    return response(400, { ok: false, error: "invalid_episode" });
  }

  const key = makeCacheKey(title, year, season, episode);
  const cached = debug ? null : getCached(key);
  if (cached) return response(200, cached);

  // Serialize browser launches within a warm function instance to reduce RAM pressure.
  const run = browserQueue.then(() => extractEmbedJob({ title, year, season, episode, debug }));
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
