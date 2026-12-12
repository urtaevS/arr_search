import axios from "axios";
import iconv from "iconv-lite";

const CACHE_TTL_MS = 15 * 60 * 1000;
const descriptionCache = new Map();

function decodeHtmlBuffer(buffer, contentType = "") {
    const ctMatch = String(contentType).match(/charset=([^;\s]+)/i);
    let charset = ctMatch ? ctMatch[1].trim().toLowerCase() : "";

    if (!charset) {
        const headAscii = buffer.subarray(0, 4096).toString("latin1");
        const metaMatch =
            headAscii.match(/<meta[^>]+charset=["']?([^"'\s/>]+)/i) ||
            headAscii.match(/content=["'][^"']*charset=([^"'\s;]+)/i);
        if (metaMatch) {
            charset = metaMatch[1].trim().toLowerCase();
        }
    }

    if (charset === "cp1251" || charset === "windows-1251" || charset === "win-1251") {
        return iconv.decode(buffer, "win1251");
    }
    return buffer.toString("utf-8");
}

function isCloudflareChallenge(status, headers = {}, html = "") {
    if (headers["cf-mitigated"] === "challenge") return true;
    if (status === 403 || status === 503) {
        const lower = String(html).toLowerCase();
        if (
            lower.includes("just a moment") ||
            lower.includes("cf-browser-verification") ||
            lower.includes("attention required! | cloudflare") ||
            lower.includes("enable javascript and cookies to continue")
        ) {
            return true;
        }
    }
    return false;
}

function decodeHtmlEntities(str) {
    return str
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, "\"")
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&mdash;/gi, "—")
        .replace(/&ndash;/gi, "–")
        .replace(/&laquo;/gi, "«")
        .replace(/&raquo;/gi, "»")
        .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function htmlToCleanText(html) {
    let text = String(html || "");
    text = text.replace(/<script[\s\S]*?<\/script>/gi, "");
    text = text.replace(/<style[\s\S]*?<\/style>/gi, "");
    text = text.replace(/<br\s*\/?>/gi, "\n");
    text = text.replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, "\n");
    text = text.replace(/<li[^>]*>/gi, "• ");
    text = text.replace(/<[^>]+>/g, "");
    text = decodeHtmlEntities(text);
    text = text.replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n");
    text = text.replace(/\n{3,}/g, "\n\n").trim();
    return text;
}

function extractBalancedTagContent(html, startIndex, tagName) {
    const openRe = new RegExp(`<${tagName}\\b[^>]*>`, "gi");
    const closeRe = new RegExp(`</${tagName}>`, "gi");
    let depth = 1;
    let pos = startIndex;

    while (depth > 0 && pos < html.length) {
        openRe.lastIndex = pos;
        closeRe.lastIndex = pos;
        const nextOpen = openRe.exec(html);
        const nextClose = closeRe.exec(html);

        if (!nextClose) break;
        if (nextOpen && nextOpen.index < nextClose.index) {
            depth++;
            pos = nextOpen.index + nextOpen[0].length;
        } else {
            depth--;
            if (depth === 0) {
                return html.slice(startIndex, nextClose.index);
            }
            pos = nextClose.index + nextClose[0].length;
        }
    }
    return "";
}

function extractDescriptionFromHtml(html, url) {
    const lowerUrl = String(url || "").toLowerCase();

    const trackerPatterns = [];
    if (lowerUrl.includes("rutracker")) {
        trackerPatterns.push({ re: /<div[^>]*class=["'][^"']*\bpost_body\b[^"']*["'][^>]*>/i, tag: "div" });
    } else if (lowerUrl.includes("rutor")) {
        trackerPatterns.push({ re: /<table[^>]*id=["']details["'][^>]*>/i, tag: "table" });
    } else if (lowerUrl.includes("nnmclub") || lowerUrl.includes("nnm-club")) {
        trackerPatterns.push({ re: /<div[^>]*class=["'][^"']*\bpostbody\b[^"']*["'][^>]*>/i, tag: "div" });
    } else if (lowerUrl.includes("kinozal")) {
        trackerPatterns.push({ re: /<div[^>]*class=["'][^"']*\bbx1\b[^"']*["'][^>]*>/i, tag: "div" });
    }

    for (const { re, tag } of trackerPatterns) {
        const match = re.exec(html);
        if (match) {
            const inner = extractBalancedTagContent(html, match.index + match[0].length, tag);
            const cleaned = htmlToCleanText(inner);
            if (cleaned.length >= 40) {
                return cleaned;
            }
        }
    }

    const ogMatch =
        html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([\s\S]*?)["'][^>]*>/i) ||
        html.match(/<meta[^>]+content=["']([\s\S]*?)["'][^>]+property=["']og:description["'][^>]*>/i);
    if (ogMatch && ogMatch[1]) {
        const cleaned = decodeHtmlEntities(ogMatch[1]).trim();
        if (cleaned.length >= 20) return cleaned;
    }

    const metaMatch =
        html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([\s\S]*?)["'][^>]*>/i) ||
        html.match(/<meta[^>]+content=["']([\s\S]*?)["'][^>]+name=["']description["'][^>]*>/i);
    if (metaMatch && metaMatch[1]) {
        const cleaned = decodeHtmlEntities(metaMatch[1]).trim();
        if (cleaned.length >= 20) return cleaned;
    }

    return "";
}

async function fetchViaFlareSolverr(url, solverUrl) {
    const endpoint = `${String(solverUrl).replace(/\/+$/, "")}/v1`;
    const resp = await axios.post(
        endpoint,
        {
            cmd: "request.get",
            url,
            maxTimeout: 60000
        },
        { timeout: 65000 }
    );

    const solution = resp.data?.solution;
    if (!solution || !solution.response) {
        throw new Error(resp.data?.message || "FlareSolverr не вернул HTML страницы");
    }
    return String(solution.response);
}

export async function fetchTrackerDescription(url) {
    if (!url || !/^https?:\/\//i.test(url)) {
        return { ok: false, error: "Некорректная ссылка на трекер." };
    }

    const cached = descriptionCache.get(url);
    if (cached && Date.now() - cached.createdAt < CACHE_TTL_MS) {
        return cached.result;
    }

    const solverUrl = (process.env.FLARESOLVERR_URL || "").trim();
    let html = "";
    let viaSolver = false;

    try {
        const resp = await axios.get(url, {
            responseType: "arraybuffer",
            timeout: 15000,
            maxRedirects: 5,
            validateStatus: () => true,
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7"
            }
        });

        const decoded = decodeHtmlBuffer(Buffer.from(resp.data), resp.headers["content-type"]);

        if (isCloudflareChallenge(resp.status, resp.headers, decoded)) {
            if (!solverUrl) {
                return {
                    ok: false,
                    error: "Страница защищена Cloudflare/капчей. Укажите FlareSolverr / Byparr URL в настройках."
                };
            }
            html = await fetchViaFlareSolverr(url, solverUrl);
            viaSolver = true;
        } else if (resp.status >= 400) {
            return { ok: false, error: `Трекер вернул ошибку HTTP ${resp.status}.` };
        } else {
            html = decoded;
        }
    } catch (err) {
        if (solverUrl) {
            try {
                html = await fetchViaFlareSolverr(url, solverUrl);
                viaSolver = true;
            } catch (solverErr) {
                return { ok: false, error: `Ошибка загрузки через FlareSolverr: ${solverErr.message}` };
            }
        } else {
            return { ok: false, error: `Не удалось загрузить страницу: ${err.message}` };
        }
    }

    const description = extractDescriptionFromHtml(html, url);
    if (!description) {
        return {
            ok: false,
            error: "Не удалось извлечь описание со страницы (возможно, требуется авторизация на трекере)."
        };
    }

    const result = { ok: true, description, viaSolver };
    descriptionCache.set(url, { result, createdAt: Date.now() });
    return result;
}
