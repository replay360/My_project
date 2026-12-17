import asyncio
import json
import re
import unicodedata
from urllib.parse import urljoin, urlparse
from playwright.async_api import async_playwright

BASE_URL = "https://www.egybest.co.in"
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
AR_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩", "0123456789")
NOISE = {
    "hd", "cam", "webrip", "bluray", "mtrjm", "fylm", "mslsl",
    "مشاهدة", "فيلم", "مسلسل", "مترجم", "مترجمة", "مدبلج",
    "اون", "أون", "لاين", "اونلاين",
}


class ExtractionError(Exception):
    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code = code
        self.details = details or {}


def norm(s: str) -> str:
    s = (s or "").translate(AR_DIGITS).lower()
    s = "".join(c for c in unicodedata.normalize("NFKD", s)
                if unicodedata.category(c) != "Mn")
    s = re.sub(r"[^\w\s]", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def clean_tokens(text: str, year: str = "") -> list[str]:
    toks = [w for w in norm(text).split() if w not in NOISE and w != year]
    return [w for w in toks if len(w) > 1 or w.isdigit()]


def pick_best_result(results, title, year="", prefer_series=False):
    if not results:
        return None
    target_norm = norm(title)
    target_tokens = clean_tokens(title, year)
    target_year = int(year) if str(year).isdigit() else None
    best_item, best_score = None, -10**9

    for item in results:
        is_series = bool(item.get("is_series")) or (
            str(item.get("type") or "").lower() in {"series", "tv", "show"}
        )
        if prefer_series != is_series:
            continue
        orig = norm(item.get("original_title") or "")
        name = norm(item.get("name") or "")
        combined = f"{orig} {name}".strip()
        hits = sum(1 for w in target_tokens if f" {w} " in f" {combined} ")
        if target_tokens and hits == 0:
            continue

        score = hits * 20
        if target_norm and orig == target_norm:
            score += 60
        elif target_norm and target_norm in orig:
            score += 35
        elif target_norm and target_norm in name:
            score += 25

        penalties = {"making", "behind", "scenes", "documentary", "وثائقي", "كواليس"}
        if any(f" {w} " in f" {orig} " and f" {w} " not in f" {target_norm} " for w in penalties):
            score -= 35

        item_year = item.get("year")
        if target_year is not None and item_year is not None:
            try:
                score += 40 if int(item_year) == target_year else -60
            except (TypeError, ValueError):
                pass
        if item.get("fully_synced"):
            score += 5
        if score > best_score:
            best_score, best_item = score, item
    return best_item


def build_slug(item, is_series=False):
    name = (item.get("name") or "").strip().lower()
    orig = (item.get("original_title") or "").strip().lower()
    year = str(item.get("year") or "").strip()
    replacements = {
        "فيلم": "fylm", "مسلسل": "mslsl", "مترجم": "mtrjm",
        "مترجمة": "mtrjm", "مدبلج": "mdblj",
    }
    temp = name
    for ar, en in replacements.items():
        temp = re.sub(rf"\b{re.escape(ar)}\b", en, temp)
    slug = re.sub(r"[^a-z0-9]+", "-", temp).strip("-")
    if not slug and orig:
        slug = re.sub(r"[^a-z0-9]+", "-", orig).strip("-")
        if year and year not in slug:
            slug = f"{slug}-{year}"
        if is_series and not slug.endswith("-mslsl"):
            slug = f"{slug}-mslsl"
    return slug


async def click_search_icon_and_type(page, title):
    icon_selectors = [
        "button[aria-label*='بحث']", "button[aria-label*='Search' i]",
        "[class*='search'] button", "[class*='search-icon']",
        "[class*='searchIcon']", "header button", "nav button",
    ]
    input_selectors = [
        "input[type='search']", "input[placeholder*='بحث']",
        "input[placeholder*='Search' i]", "header input", "nav input",
        "input[name*='s']", "input[class*='search' i]", "input[id*='search' i]",
    ]

    async def visible_input():
        for selector in input_selectors:
            loc = page.locator(selector)
            for i in range(min(await loc.count(), 5)):
                item = loc.nth(i)
                try:
                    if await item.is_visible():
                        return item
                except Exception:
                    pass
        return None

    box = await visible_input()
    if not box:
        for selector in icon_selectors:
            loc = page.locator(selector)
            for i in range(min(await loc.count(), 8)):
                btn = loc.nth(i)
                try:
                    if await btn.is_visible():
                        await btn.click()
                        await asyncio.sleep(0.8)
                        box = await visible_input()
                        if box:
                            break
                except Exception:
                    pass
            if box:
                break
    if not box:
        try:
            await page.keyboard.press("/")
            await asyncio.sleep(0.8)
            box = await visible_input()
        except Exception:
            pass
    if not box:
        return False
    await box.click()
    await box.fill("")
    await box.type(title, delay=130)
    return True


async def fetch_search_results_via_ui(page, title):
    captured = []

    async def on_response(resp):
        nonlocal captured
        try:
            if "loader=searchPage" not in resp.url and "/search/" not in resp.url:
                return
            if resp.status != 200:
                return
            data = json.loads(await resp.text())
            if isinstance(data, dict) and isinstance(data.get("results"), list) and data["results"]:
                captured = data["results"]
        except Exception:
            pass

    page.on("response", on_response)
    response = await page.goto(BASE_URL, wait_until="domcontentloaded", timeout=45000)
    await asyncio.sleep(3)

    title_text = (await page.title()).lower()
    body_text = ""
    try:
        body_text = (await page.locator("body").inner_text(timeout=3000))[:1500].lower()
    except Exception:
        pass

    if "just a moment" in title_text or "security verification" in body_text or "performing security verification" in body_text:
        page.remove_listener("response", on_response)
        raise ExtractionError(
            "cloudflare_challenge",
            "EgyBest returned a Cloudflare security challenge from this hosting environment.",
            {"http_status": response.status if response else None, "page_title": await page.title()}
        )

    typed = await click_search_icon_and_type(page, title)
    if not typed:
        page.remove_listener("response", on_response)
        raise ExtractionError("search_box_not_found", "Could not find a visible search field on EgyBest.")

    for _ in range(16):
        if captured:
            break
        await asyncio.sleep(0.5)
    page.remove_listener("response", on_response)
    return captured


async def open_season_and_episode(page, title_url, season, episode):
    await page.goto(f"{title_url}/season/{season}", wait_until="domcontentloaded", timeout=45000)
    await asyncio.sleep(2.5)
    body = await page.locator("body").inner_text()
    if "404" in body:
        btn = page.locator("a, button, div").filter(
            has_text=re.compile(rf"^\s*{season}\s*$")
        ).first
        if await btn.count():
            await btn.click()
            await asyncio.sleep(2.5)

    await page.goto(
        f"{title_url}/season/{season}/episode/{episode}",
        wait_until="domcontentloaded", timeout=45000
    )
    await asyncio.sleep(2.5)
    body = await page.locator("body").inner_text()
    if "404" in body:
        ep_loc = page.locator("a, div, li").filter(
            has_text=re.compile(
                rf"(الحلقة\s*0?{episode}\b|episode\s*0?{episode}\b|\b{episode:02d}\b)", re.I
            )
        ).first
        if await ep_loc.count():
            await ep_loc.scroll_into_view_if_needed()
            await ep_loc.click()
            await asyncio.sleep(2.5)


async def go_to_watch_page(page):
    if "/watch/" in page.url:
        return True
    locators = [
        page.locator("a, button").filter(has_text=re.compile(r"شاهد\s*الآن|مشاهدة|watch", re.I)),
        page.locator("a[href*='/watch/']"),
    ]
    for loc in locators:
        for i in range(await loc.count()):
            el = loc.nth(i)
            try:
                if not await el.is_visible():
                    continue
                href = await el.get_attribute("href")
                if href and "/watch/" in href:
                    await page.goto(urljoin(page.url, href), wait_until="domcontentloaded", timeout=45000)
                    await asyncio.sleep(3)
                    return True
                await el.scroll_into_view_if_needed()
                await el.click()
                for _ in range(12):
                    if "/watch/" in page.url:
                        return True
                    await asyncio.sleep(0.5)
            except Exception:
                pass
    return "/watch/" in page.url


async def extract_embeds(page, wait_time=10):
    found, seen = [], set()
    site_host = urlparse(BASE_URL).netloc

    def add(url):
        if url and url.startswith("http") and url not in seen:
            seen.add(url)
            found.append(url)

    page.on("framenavigated", lambda frame: add(frame.url) if frame != page.main_frame else None)
    await asyncio.sleep(wait_time)
    dom = await page.evaluate("""() => {
        const out = [];
        for (const el of document.querySelectorAll(
            "iframe, video source, [data-embed], [data-src], [data-url]"
        )) {
            for (const attr of ["src", "data-src", "data-lazy-src", "data-embed", "data-url"]) {
                const value = el.getAttribute(attr);
                if (value && /^(https?:)?\\/\\//.test(value)) out.push(value);
            }
        }
        return out;
    }""")
    for url in dom:
        add(urljoin(page.url, url))
    for frame in page.frames:
        if frame != page.main_frame:
            add(frame.url)
    found.sort(key=lambda url: urlparse(url).netloc == site_host)
    return found


async def extract(title, year="", season=None, episode=None):
    prefer_series = season is not None or episode is not None
    async with async_playwright() as p:
        browser = await p.chromium.launch(
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage"]
        )
        try:
            context = await browser.new_context(user_agent=UA)
            page = await context.new_page()
            results = await fetch_search_results_via_ui(page, title)
            if not results:
                raise ExtractionError("no_search_results", "Search returned no usable JSON results.")

            chosen = pick_best_result(results, title, year, prefer_series)
            if not chosen or not chosen.get("id"):
                raise ExtractionError("no_matching_title", "No matching movie or series was found.")

            is_series = (
                bool(chosen.get("is_series"))
                or str(chosen.get("type") or "").lower() in {"series", "tv", "show"}
                or prefer_series
            )
            slug = build_slug(chosen, is_series)
            title_url = f"{BASE_URL}/titles/{chosen['id']}/{slug}" if slug else f"{BASE_URL}/titles/{chosen['id']}"
            await page.goto(title_url, wait_until="domcontentloaded", timeout=45000)
            await asyncio.sleep(2)

            body = await page.locator("body").inner_text()
            if "404" in body or "/titles/" not in page.url:
                raise ExtractionError("title_page_failed", "Could not open the selected title page.")

            if is_series:
                await open_season_and_episode(
                    page, title_url.rstrip("/"),
                    season if season is not None else 1,
                    episode if episode is not None else 1
                )

            entered_watch = await go_to_watch_page(page)
            embeds = await extract_embeds(page, 10)
            return {
                "ok": True,
                "title": chosen.get("original_title") or chosen.get("name"),
                "year": chosen.get("year"),
                "type": "series" if is_series else "movie",
                "title_url": title_url,
                "watch_url": page.url,
                "entered_watch": entered_watch,
                "embed_urls": embeds,
                "embed_url": embeds[0] if embeds else None,
            }
        finally:
            await browser.close()
