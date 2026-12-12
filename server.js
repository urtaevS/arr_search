import express from "express";
import axios from "axios";
import dotenv from "dotenv";
import path from "path";
import http from "http";
import https from "https";
import { fileURLToPath } from "url";
import os from "os";
import fs from "fs";
import { promises as fsp } from "fs";
import crypto from "crypto";
import { initTelegramBot, syncTelegramBotConfig } from "./telegram-bot.js";

dotenv.config();

const app = express();

const PORT = process.env.PORT || 3000;

// Resolve backend URL/API key dynamically from process.env so UI settings apply immediately.
// Source keys: "prowlarr", "prowlarr2", "jackett", "jackett2".
function resolveBackend(backend) {
    const isEp2 = typeof backend === "string" && backend.endsWith("2");
    const base = isEp2 ? backend.slice(0, -1) : (backend || "prowlarr");

    // Prowlarr credentials (episode 1 or 2)
    const pUrl = isEp2 ? (process.env.PROWLARR_URL_2 || process.env.PROWLARR_URL) : process.env.PROWLARR_URL;
    const pKey = isEp2 ? (process.env.PROWLARR_API_KEY_2 || process.env.PROWLARR_API_KEY) : process.env.PROWLARR_API_KEY;

    // Jackett credentials (episode 1 or 2)
    const jUrl = isEp2 ? (process.env.JACKETT_URL_2 || process.env.JACKETT_URL) : process.env.JACKETT_URL;
    const jKey = isEp2 ? (process.env.JACKETT_API_KEY_2 || process.env.JACKETT_API_KEY) : process.env.JACKETT_API_KEY;

    // For /api/indexers the selected base's credentials are still returned as url/key
    const url = base === "prowlarr" ? pUrl : jUrl;
    const key = base === "prowlarr" ? pKey : jKey;

    return { base, ep: isEp2 ? 2 : 1, url, key, pUrl, pKey, jUrl, jKey };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Избранное и история хранятся в JSON-файлах (смонтировано через DATA_DIR в Docker)
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const FAVORITES_FILE = path.join(DATA_DIR, "favorites.json");
const HISTORY_FILE = path.join(DATA_DIR, "history.json");
const HISTORY_LIMIT = 20;

// Папка для сохранения .torrent-файлов (watch folder торрент-качалки).
// В Docker монтируется отдельным томом (./torrents:/app/torrents) и задаётся через TORRENT_WATCH_DIR.
// Локально по умолчанию — data/torrents.
function getWatchDir() {
    return process.env.TORRENT_WATCH_DIR || path.join(DATA_DIR, "torrents");
}

// =============================
// STATIC FILES
// =============================

app.use(express.static(path.join(__dirname, "public")));

app.use(express.json({ limit: "1mb" }));

// =============================
// FORMAT SIZE
// =============================

function formatSize(bytes) {

    if (!bytes || bytes <= 0) return "";

    const units = ["B", "KB", "MB", "GB", "TB"];

    let i = 0;
    let value = bytes;

    while (value >= 1024 && i < units.length - 1) {

        value /= 1024;
        i++;

    }

    return `${value.toFixed(1)} ${units[i]}`;

}

// =============================
// NORMALIZE RESULT
// =============================

function normalize(item) {

    return {

        title: item.Title,

        tracker: item.Tracker,

        source: "jackett",

        size: formatSize(item.Size),

        sizeBytes: item.Size ?? 0,

        seeders: item.Seeders ?? 0,

        leechers: item.Peers ?? 0,

        publishDate: item.PublishDate || null,

        magnet: item.MagnetUri || "",

        torrent: item.Link || "",

        details: item.Details || "",

        category: item.CategoryDesc || "",

        tags: []

    };

}

function normalizeProwlarr(item) {

    const rawMagnet = typeof item.magnetUrl === "string" ? item.magnetUrl.trim() : "";
    const rawHash = typeof item.infoHash === "string" ? item.infoHash.trim() : "";
    let magnet = "";

    if (/^magnet:/i.test(rawMagnet)) {
        magnet = rawMagnet;
    } else if (/^[a-fA-F0-9]{40}$/.test(rawHash) || /^[A-Z2-7]{32}$/i.test(rawHash)) {
        magnet = buildMagnetLink({ infoHash: rawHash, name: item.title || "" });
    }

    return {

        title: item.title,

        tracker: item.indexer,

        source: "prowlarr",

        size: formatSize(item.size),

        sizeBytes: item.size ?? 0,

        seeders: item.seeders ?? 0,

        leechers: item.peers ?? 0,

        publishDate: item.publishDate || null,

        magnet,

        torrent: item.downloadUrl || "",

        details: item.infoUrl || item.guid || "",

        category: Array.isArray(item.categories) ? item.categories.map(c => {
            if (typeof c === "string") return c;
            if (typeof c?.name === "string" && c.name) return c.name;
            if (typeof c?.categoryName === "string" && c.categoryName) return c.categoryName;
            if (typeof c?.title === "string" && c.title) return c.title;
            return null;
        }).filter(Boolean).join(", ") : "",
        tags: []
    };
}

// =============================
// MAGNET LINK CONVERSION
// =============================

const PUBLIC_TRACKERS = [
    "udp://tracker.opentrackr.org:1337/announce",
    "udp://open.demonii.com:1337/announce",
    "udp://open.stealth.si:80/announce",
    "udp://tracker.torrent.eu.org:451/announce",
    "udp://exodus.desync.com:6969/announce",
    "udp://tracker.moeking.me:6969/announce",
    "http://retracker.lanta.me:2710/announce",
    "udp://tracker.dler.org:6969/announce"
];

const MAGNET_CACHE_MAX = 1000;
const magnetCache = new Map();

function getAllowedBackendOrigins() {
    const urls = [
        process.env.PROWLARR_URL,
        process.env.PROWLARR_URL_2,
        process.env.JACKETT_URL,
        process.env.JACKETT_URL_2
    ];
    const origins = new Set();
    for (const u of urls) {
        if (!u || typeof u !== "string") continue;
        try {
            origins.add(new URL(u.trim()).origin);
        } catch (_) {}
    }
    return origins;
}

function isPrivateOrLocalHost(hostname) {
    const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    if (!h) return true;
    if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
    if (h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) return true;

    const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
        const a = Number(ipv4[1]);
        const b = Number(ipv4[2]);
        if (a === 10 || a === 127 || a === 0) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
    }
    return false;
}

function isAllowedBackendUrl(targetUrl) {
    try {
        const parsed = new URL(targetUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        const origins = getAllowedBackendOrigins();
        return origins.has(parsed.origin);
    } catch (_) {
        return false;
    }
}

function isAllowedRedirectUrl(targetUrl) {
    try {
        const parsed = new URL(targetUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        if (getAllowedBackendOrigins().has(parsed.origin)) return true;
        return !isPrivateOrLocalHost(parsed.hostname);
    } catch (_) {
        return false;
    }
}

function getCachedMagnet(url) {
    return magnetCache.get(url) || null;
}

function setCachedMagnet(url, magnet) {
    if (!url || !magnet) return;
    if (magnetCache.size >= MAGNET_CACHE_MAX) {
        const oldestKey = magnetCache.keys().next().value;
        magnetCache.delete(oldestKey);
    }
    magnetCache.set(url, magnet);
}

function buildMagnetLink({ infoHash, name = "", trackers = [] }) {
    const hash = String(infoHash || "").trim().toLowerCase();
    if (!hash) return "";

    const parts = [`magnet:?xt=urn:btih:${hash}`];
    if (name && String(name).trim()) {
        parts.push(`dn=${encodeURIComponent(String(name).trim())}`);
    }

    const seen = new Set();
    for (const tr of [...trackers, ...PUBLIC_TRACKERS]) {
        const s = typeof tr === "string" ? tr.trim() : "";
        if (!s || seen.has(s)) continue;
        seen.add(s);
        parts.push(`tr=${encodeURIComponent(s)}`);
    }

    return parts.join("&");
}

function decodeBencodeValue(buf, offset, captureInfo = false) {
    if (offset >= buf.length) throw new Error("Unexpected EOF in bencode");
    const ch = buf[offset];

    // Integer: i<num>e
    if (ch === 0x69) {
        const end = buf.indexOf(0x65, offset + 1);
        if (end === -1) throw new Error("Unterminated bencode integer");
        const num = Number(buf.subarray(offset + 1, end).toString("ascii"));
        return { value: num, next: end + 1 };
    }

    // List: l...e
    if (ch === 0x6c) {
        let pos = offset + 1;
        const list = [];
        while (pos < buf.length && buf[pos] !== 0x65) {
            const item = decodeBencodeValue(buf, pos, false);
            list.push(item.value);
            pos = item.next;
        }
        if (pos >= buf.length) throw new Error("Unterminated bencode list");
        return { value: list, next: pos + 1 };
    }

    // Dict: d...e
    if (ch === 0x64) {
        let pos = offset + 1;
        const dict = {};
        let infoSlice = null;
        while (pos < buf.length && buf[pos] !== 0x65) {
            const keyRes = decodeBencodeValue(buf, pos, false);
            const key = Buffer.isBuffer(keyRes.value)
                ? keyRes.value.toString("utf8")
                : String(keyRes.value);
            const valStart = keyRes.next;
            const valRes = decodeBencodeValue(buf, valStart, false);
            if (captureInfo && key === "info") {
                infoSlice = buf.subarray(valStart, valRes.next);
            }
            dict[key] = valRes.value;
            pos = valRes.next;
        }
        if (pos >= buf.length) throw new Error("Unterminated bencode dict");
        return { value: dict, next: pos + 1, infoSlice };
    }

    // Byte string: <len>:<bytes>
    const colon = buf.indexOf(0x3a, offset);
    if (colon === -1) throw new Error("Invalid bencode string");
    const len = Number(buf.subarray(offset, colon).toString("ascii"));
    if (!Number.isFinite(len) || len < 0) throw new Error("Invalid bencode string length");
    const start = colon + 1;
    const end = start + len;
    if (end > buf.length) throw new Error("Truncated bencode string");
    return { value: buf.subarray(start, end), next: end };
}

function parseTorrentBuffer(buf, fallbackTitle = "") {
    if (!Buffer.isBuffer(buf) || buf.length < 8 || buf[0] !== 0x64) {
        throw new Error("Not a valid bencoded torrent");
    }

    const root = decodeBencodeValue(buf, 0, true);
    if (!root.infoSlice || root.infoSlice.length === 0) {
        throw new Error("Missing info dictionary in torrent");
    }

    const infoHash = crypto.createHash("sha1").update(root.infoSlice).digest("hex");
    const dict = root.value || {};
    const info = dict.info || {};

    let name = "";
    if (Buffer.isBuffer(info["name.utf-8"])) {
        name = info["name.utf-8"].toString("utf8");
    } else if (Buffer.isBuffer(info.name)) {
        name = info.name.toString("utf8");
    } else {
        name = fallbackTitle || "";
    }

    const trackers = [];
    if (Buffer.isBuffer(dict.announce)) {
        trackers.push(dict.announce.toString("utf8"));
    }
    if (Array.isArray(dict["announce-list"])) {
        for (const tier of dict["announce-list"]) {
            if (Array.isArray(tier)) {
                for (const tr of tier) {
                    if (Buffer.isBuffer(tr)) trackers.push(tr.toString("utf8"));
                }
            } else if (Buffer.isBuffer(tier)) {
                trackers.push(tier.toString("utf8"));
            }
        }
    }

    return buildMagnetLink({ infoHash, name, trackers });
}

async function resolveUrlToMagnet(url, title = "") {
    const raw = typeof url === "string" ? url.trim() : "";
    if (!raw) return { magnet: "", resolved: false };

    if (/^magnet:/i.test(raw)) {
        return { magnet: raw, resolved: true };
    }

    if (!/^https?:\/\//i.test(raw)) {
        return { magnet: raw, resolved: false };
    }

    if (!isAllowedBackendUrl(raw)) {
        console.warn("[magnet] Заблокирован SSRF-запрос к неразрешённому хосту");
        return { magnet: raw, resolved: false };
    }

    const cached = getCachedMagnet(raw);
    if (cached) {
        return { magnet: cached, resolved: true };
    }

    try {
        let currentUrl = raw;
        let buf = null;

        for (let i = 0; i < 6; i++) {
            const resp = await axios.get(currentUrl, {
                responseType: "arraybuffer",
                timeout: 15000,
                maxRedirects: 0,
                headers: { "User-Agent": "TorrentSearch/1.0" },
                validateStatus: (s) => s >= 200 && s < 400
            });

            if (resp.status >= 300 && resp.status < 400) {
                const loc = resp.headers && resp.headers.location;
                if (!loc) break;
                if (/^magnet:/i.test(loc)) {
                    setCachedMagnet(raw, loc);
                    return { magnet: loc, resolved: true };
                }
                const nextUrl = new URL(loc, currentUrl).toString();
                if (!isAllowedRedirectUrl(nextUrl)) {
                    console.warn("[magnet] Заблокирован редирект на внутренний адрес");
                    break;
                }
                currentUrl = nextUrl;
                continue;
            }

            buf = Buffer.from(resp.data);
            break;
        }

        if (buf) {
            const magnet = parseTorrentBuffer(buf, title);
            if (magnet) {
                setCachedMagnet(raw, magnet);
                return { magnet, resolved: true };
            }
        }
    } catch (err) {
        console.warn("[magnet] Не удалось сконвертировать ссылку:", err.message);
    }

    return { magnet: raw, resolved: false };
}

async function resolveResultsMagnets(results, concurrency = 5) {
    if (!Array.isArray(results) || results.length === 0) return results;

    const queue = results.filter(item => !item.magnet && item.torrent);
    let idx = 0;

    const worker = async () => {
        while (idx < queue.length) {
            const item = queue[idx++];
            const res = await resolveUrlToMagnet(item.torrent, item.title);
            if (res.resolved && res.magnet) {
                item.magnet = res.magnet;
            }
        }
    };

    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, worker);
    await Promise.all(workers);
    return results;
}

// =============================
// SEARCH ERROR HELPERS
// =============================

let prowlarrIndexerMap = new Map(); // id -> name

function setProwlarrIndexerMap(list) {
    prowlarrIndexerMap = new Map();
    for (const item of list) {
        if (item && item.id != null) {
            prowlarrIndexerMap.set(String(item.id), item.name || item.implementationName || String(item.id));
        }
    }
}

function summarizeError(err, fallback = "Неизвестная ошибка") {
    let raw = "";
    if (typeof err === "string") {
        raw = err;
    } else if (err && err.response) {
        const st = err.response.status || "";
        const dataMsg = err.response.data?.message || err.response.data?.error || err.response.data?.Message || "";
        raw = dataMsg ? String(dataMsg) : `HTTP ${st}`;
    } else if (err && err.message) {
        raw = err.message;
    } else if (err && err.error) {
        raw = err.error;
    }
    raw = String(raw).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    if (!raw) return fallback;

    const low = raw.toLowerCase();
    if (/404|not ?found|не найден/i.test(raw)) return "404 — страница не найдена";
    if (/unavailable|недоступ|offline|не работает|не отвечает/i.test(low)) return "сервер недоступен";
    if (/timed? ?out|timeout|превышен|истек/i.test(low)) return "таймаут — сервер не ответил";
    if (/401|unauthorized/i.test(low)) return "401 — нет доступа";
    if (/403|forbidden/i.test(low)) return "403 — доступ запрещён";
    if (/429|rate ?limit/i.test(low)) return "429 — слишком много запросов";
    if (raw.length > 150) raw = raw.slice(0, 150) + "…";
    return raw || fallback;
}

// Санитизация имени файла из названия раздачи (запрещённые символы, длина, расширение)
function sanitizeFilename(name) {
    let s = String(name || "torrent")
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/\.+$/g, "")
        .slice(0, 120);
    if (!s) s = "torrent";
    return s + ".torrent";
}

// Уникальное имя файла в watch-папке (добавляет « (1)», « (2)» если файл уже существует)
function uniqueWatchPath(filePath) {
    let candidate = filePath;
    let i = 1;
    while (fs.existsSync(candidate)) {
        const ext = path.extname(filePath);
        const base = path.basename(filePath, ext);
        candidate = path.join(path.dirname(filePath), `${base} (${i})${ext}`);
        i++;
    }
    return candidate;
}

function parseIndexerErrors(raw) {
    if (typeof raw !== "string") return [];
    const out = [];
    const seen = new Set();
    const add = (indexer, message) => {
        const key = indexer + "|" + message;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({ indexer, message });
    };

    // "HTTP Error - Res: HTTP/2.0 [GET] https://megapeer.vip/...: 404.NotFound (...)"
    const re1 = /\[GET\]\s+(\S+?):\s+(\d{3}(?:\.\w+)?)/g;
    let m;
    while ((m = re1.exec(raw)) !== null) {
        let host = m[1];
        try { host = new URL(m[1]).hostname.replace(/^www\./, ""); } catch { /* keep */ }
        add(host, m[2]);
    }

    // "RuTracker.org server is currently unavailable. ... Http request timed out"
    // Сканируем каждый домен и ищем ключевое слово ошибки до следующего домена,
    // чтобы не «приписывать» чужую ошибку соседнему трекеру.
    const domainRe = /([A-Za-z0-9][A-Za-z0-9.-]*(?:\.(?:org|ru|com|net|vip|me|is|info|su|cc|tv|ws|xyz|biz|name|site|app|top|online)))\b/gi;
    const kwRe = /unavailable|недоступн|timed ?out|timeout|ошибк/gi;
    const domains = [];
    let dm;
    while ((dm = domainRe.exec(raw)) !== null) {
        domains.push({ host: dm[1].replace(/^www\./, ""), pos: dm.index });
    }
    for (let i = 0; i < domains.length; i++) {
        const d = domains[i];
        const end = (i + 1 < domains.length) ? domains[i + 1].pos : raw.length;
        const chunk = raw.slice(d.pos, end);
        const kw = chunk.match(kwRe);
        if (kw) {
            let message = "ошибка";
            if (/unavailable|недоступн/i.test(kw[0])) message = "сервер недоступен";
            else if (/timed ?out|timeout/i.test(kw[0])) message = "таймаут — сервер не ответил";
            add(d.host, message);
        }
    }

    return out;
}

async function searchSingleIndexer(query, indexerId, categoryList = [], pUrl = process.env.PROWLARR_URL, pKey = process.env.PROWLARR_API_KEY) {

    const searchUrl = new URL(`${pUrl}/api/v1/search`);
    searchUrl.searchParams.set("apikey", pKey);
    searchUrl.searchParams.set("query", query);
    searchUrl.searchParams.append("indexerIds", indexerId);

    if (categoryList.length > 0) {
        categoryList.forEach(cid => searchUrl.searchParams.append("categories", cid));
    }

    const response = await axios.get(searchUrl.toString(), { timeout: 30000 });

    const rawData = response.data || [];

    return (Array.isArray(rawData) ? rawData : [])
        .map(normalizeProwlarr);

}

async function warmupProwlarr() {

    const pUrl = process.env.PROWLARR_URL;
    const pKey = process.env.PROWLARR_API_KEY;
    if (!pUrl || !pKey) return;

    console.log("[warmup] Prowlarr предварительный прогрев...");

    try {

        // 1. Запрашиваем список индексаторов (инициализация соединения)
        const parsed = new URL(`${pUrl}/api/v1/indexer`);
        parsed.searchParams.set("apikey", pKey);

        const idxResponse = await axios.get(parsed.toString(), { timeout: 10000 });

        const idxData = idxResponse.data || [];

        if (Array.isArray(idxData)) {
            console.log("[warmup] Prowlarr: получено " + idxData.length + " индексаторов");
            setProwlarrIndexerMap(idxData);
        }

        // 2. Лёгкий тестовый поисковый запрос для прогрева кэша
        const searchUrl = new URL(`${pUrl}/api/v1/search`);
        searchUrl.searchParams.set("apikey", pKey);
        searchUrl.searchParams.set("query", "test");

        await axios.get(searchUrl.toString(), { timeout: 15000 });

        console.log("[warmup] Prowlarr поисковый тест выполнен");

    } catch (error) {

        console.warn("[warmup] Prowlarr ошибка прогрева:", error.message);

    }

    console.log("[warmup] Prowlarr прогрев завершён");

}

// =============================
// CATEGORIES API
// =============================

app.get("/api/categories", async (req, res) => {

    const rb = resolveBackend(req.query.backend || "prowlarr");
    if (!rb.pUrl || !rb.pKey) {
        return res.json([]);
    }

    try {

        const parsed = new URL(`${rb.pUrl}/api/v1/indexer`);
        parsed.searchParams.set("apikey", rb.pKey);

        const response = await axios.get(parsed.toString(), { timeout: 10000 });

        const data = response.data || [];

        const seen = new Map();

        for (const idx of Array.isArray(data) ? data : []) {

            const cats = idx.capabilities?.categories || [];

            for (const cat of cats) {

                if (!seen.has(cat.id)) {
                    seen.set(cat.id, {
                        id: cat.id,
                        name: cat.name
                    });
                }

            }

        }

        const categories = Array.from(seen.values())
            .filter(cat => cat.id < 10000)
            .sort((a, b) => a.name.localeCompare(b.name));

        return res.json(categories);

    } catch (error) {

        console.error("[categories] Prowlarr fetch failed:", error.message);
        return res.json([]);

    }

});

// =============================
// INDEXERS API
// =============================

async function getIndexersList(backend = "") {

    const rb = resolveBackend(backend);

    // 1. Если выбран Prowlarr (или Prowlarr настроен и не выбран Jackett)
    if (rb.base !== "jackett" && rb.url && rb.key) {

        try {

            const parsed = new URL(`${rb.url}/api/v1/indexer`);
            parsed.searchParams.set("apikey", rb.key);

            const response = await axios.get(parsed.toString(), { timeout: 10000 });

            const data = response.data || [];

            const indexers = Array.isArray(data)
                ? data
                    .filter(item => item.enabled !== false)
                    .map(item => ({
                        id: String(item.id),
                        name: item.name || item.implementationName || String(item.id),
                        type: "",
                        icon: ""
                    }))
                : [];

            setProwlarrIndexerMap(data);

            return indexers;

        } catch (error) {

            console.error("[indexers] Prowlarr fetch failed:", error.message);

        }

    }

    // Если был явно выбран Prowlarr — не падаем на Jackett
    if (rb.base === "prowlarr") {
        return [];
    }

    // 2. Fallback на Jackett
    let indexers = [];

    if (rb.ep === 2 ? process.env.JACKETT_INDEXERS_2 : process.env.JACKETT_INDEXERS) {

        const NAME_MAP = {
            "anidub": "AniDUB",
            "anilibria": "Anilibria",
            "bigfangroup": "BigFANGroup",
            "kinozal": "Kinozal",
            "limetorrents": "LimeTorrents",
            "lostfilm": "LostFilm.tv",
            "megapeer": "MegaPeer",
            "metaltracker": "Metal Tracker",
            "noname-club": "NoNaMe Club",
            "rustorka": "Rustorka",
            "rutor": "RuTor",
            "rutracker": "RuTracker.org",
            "rutracker-ru": "RuTracker.RU",
            "tapochek": "Tapochek"
        };

        indexers = (rb.ep === 2 ? process.env.JACKETT_INDEXERS_2 : process.env.JACKETT_INDEXERS)
            .split(",")
            .map(s => s.trim())
            .filter(Boolean)
            .map(id => ({
                id,
                name: NAME_MAP[id] || id,
                type: "",
                icon: ""
            }));

        return indexers;

    }

    // 2. Попытка через Jackett API (требуется сессионная cookie)
    try {

        const data = await fetchWithCookie(

            `${rb.url}/api/v2.0/indexers`,

            rb.key

        );

        let raw = data || [];

        if (!Array.isArray(raw)) {

            raw = raw?.Indexers || raw?.indexers
                || raw?.ConfiguredIndexers || raw?.configuredIndexers
                || [];

            if (!Array.isArray(raw) && typeof raw === "object" && raw !== null) {

                const found = Object.values(raw).find(Array.isArray);
                if (found) raw = found;

            }

        }

        if (!Array.isArray(raw)) raw = [];

        indexers = raw
            .filter(item => item.configured !== false)
            .map(item => ({

                id: item.id,
                name: item.name || item.title || item.id,
                type: item.type || "",
                icon: item.icon || ""

            }));

    } catch (error) {

        console.error("[indexers] API fetch failed:", error.message);

    }

    return indexers;

}

function getAvailableBackends() {
    const defs = [
        { key: "prowlarr", en: "PROWLARR_ENABLED", url: "PROWLARR_URL", api: "PROWLARR_API_KEY", name: "PROWLARR_NAME", defName: "Prowlarr" },
        { key: "prowlarr2", en: "PROWLARR_ENABLED_2", url: "PROWLARR_URL_2", api: "PROWLARR_API_KEY_2", name: "PROWLARR_NAME_2", defName: "Prowlarr 2" },
        { key: "jackett", en: "JACKETT_ENABLED", url: "JACKETT_URL", api: "JACKETT_API_KEY", name: "JACKETT_NAME", defName: "Jackett" },
        { key: "jackett2", en: "JACKETT_ENABLED_2", url: "JACKETT_URL_2", api: "JACKETT_API_KEY_2", name: "JACKETT_NAME_2", defName: "Jackett 2" }
    ];
    return defs
        .filter(d => (process.env[d.en] === "true" || process.env[d.en] === "1") && process.env[d.url] && process.env[d.api])
        .map(d => ({ key: d.key, name: (process.env[d.name] || "").trim() || d.defName }));
}

app.get("/api/indexers", async (req, res) => {

    const backend = req.query.backend || "";
    const indexers = await getIndexersList(backend);
    res.json(indexers);

});

function fetchWithCookie(url, apikey) {

    return new Promise((resolve) => {

        const parsed = new URL(url);
        parsed.searchParams.set("apikey", apikey);

        const options = {
            hostname: parsed.hostname,
            port: parsed.port,
            path: parsed.pathname + parsed.search,
            method: "GET",
            timeout: 5000,
            headers: {
                "Cookie": `apikey=${apikey}`,
                "User-Agent": "TorrentSearch/1.0"
            }
        };

        const transport = parsed.protocol === "https:" ? https : http;

        const req = transport.request(options, (response) => {

            // Любой не-200 — не JSON → null
            if (response.statusCode !== 200) {
                return resolve(null);
            }

            let body = "";
            response.on("data", chunk => body += chunk);
            response.on("end", () => {
                try {
                    resolve(JSON.parse(body));
                } catch {
                    resolve(null);
                }
            });

        });

        req.on("error", () => resolve(null));
        req.on("timeout", () => { req.destroy(); resolve(null); });

        req.end();

    });

}

// =============================
// SEARCH API
// =============================

async function executeSearch({ query, backend = "", trackers = "", categories = "", resolveMagnets = false }) {

    const q = String(query || "").trim();
    if (!q) return { results: [], errors: [] };

    const { base, pUrl, pKey, jUrl, jKey } = resolveBackend(backend);

    const finalize = async (resultsList) => {
        if (resolveMagnets && Array.isArray(resultsList) && resultsList.length > 0) {
            await resolveResultsMagnets(resultsList);
        }
        return { results: resultsList, errors: searchErrors };
    };

    const trackerStr = String(trackers || "").trim();
    const trackerList = trackerStr ? trackerStr.split(",").map(s => s.trim()).filter(Boolean) : [];
    const catStr = String(categories || "").trim();
    const categoryList = catStr ? catStr.split(",").map(s => s.trim()).filter(Boolean) : [];

    // Собираем ошибки трекеров, чтобы показать пользователю, что именно не сработало
    const searchErrors = [];

    const addError = (indexer, err) => {
        const message = summarizeError(err);
        const exists = searchErrors.some(e => e.indexer === indexer && e.message === message);
        if (!exists) {
            searchErrors.push({ indexer, message });
        }
    };

    // 1. Если выбран Prowlarr (или Prowlarr настроен и не выбран Jackett)
    if (base !== "jackett" && pUrl && pKey) {

        // Шаг 1 — Быстрый массовый запрос (fast path)
        let fastResults = null;
        try {

            const searchUrl = new URL(`${pUrl}/api/v1/search`);
            searchUrl.searchParams.set("apikey", pKey);
            searchUrl.searchParams.set("query", q);

            if (trackerList.length > 0) {
                trackerList.forEach(id => searchUrl.searchParams.append("indexerIds", id));
            }

            if (categoryList.length > 0) {
                categoryList.forEach(cid => searchUrl.searchParams.append("categories", cid));
            }

            const response = await axios.get(searchUrl.toString(), { timeout: 60000 });

            const rawData = response.data || [];

            // Если Prowlarr вернул пустой результат или ошибку — пробуем ещё раз
            if (!rawData || (Array.isArray(rawData) && rawData.length === 0) || rawData.error || rawData.message) {

                console.log("[search] Prowlarr вернул пустой/ошибку, повтор через 2с...");

                if (rawData && (rawData.message || rawData.error)) {
                    const parsed = parseIndexerErrors(String(rawData.message || rawData.error));
                    if (parsed.length > 0) parsed.forEach(e => addError(e.indexer, e.message));
                    else addError("Prowlarr", rawData.message || rawData.error);
                }

                await new Promise(r => setTimeout(r, 2000));

                const retryResponse = await axios.get(searchUrl.toString(), { timeout: 60000 });

                const retryData = retryResponse.data || [];

                if (retryData && (Array.isArray(retryData) ? retryData.length : !retryData.error)) {

                    const results = (Array.isArray(retryData) ? retryData : [])
                        .map(normalizeProwlarr)
                        .sort((a, b) => b.seeders - a.seeders);

                    if (results.length > 0) {
                        fastResults = results;
                    }

                }

            } else {

                fastResults = (Array.isArray(rawData) ? rawData : [])
                    .map(normalizeProwlarr)
                    .sort((a, b) => b.seeders - a.seeders);

            }

        } catch (error) {

            console.error("\n===== PROWLARR ERROR =====");
            console.error(error.message);
            console.error("===========================\n");

            const rawErr = error?.response?.data?.message || error?.response?.data?.error || error?.message || "";
            const parsed = parseIndexerErrors(String(rawErr));
            if (parsed.length > 0) parsed.forEach(e => addError(e.indexer, e.message));
            else addError("Prowlarr", error);

        }

        if (fastResults) {
            return await finalize(fastResults);
        }

        // Шаг 2 — Fault-tolerant fallback: индивидуальные запросы к каждому трекеру
        if (trackerList.length > 0) {

            console.log("[search] Fallback на индивидуальные запросы к трекерам...");

            try {

                const promises = trackerList.map(id =>
                    searchSingleIndexer(q, id, categoryList, pUrl, pKey)
                        .catch(err => {
                            const name = prowlarrIndexerMap.get(String(id)) || id;
                            console.warn("[search] Запрос к трекеру не удался:", name, "-", err?.message || "неизвестная ошибка");
                            addError(name, err);
                            return [];
                        })
                );

                const settled = await Promise.all(promises);

                let allResults = [];

                for (const arr of settled) {

                    if (Array.isArray(arr) && arr.length > 0) {

                        allResults.push(...arr);

                    }

                }

                if (allResults.length > 0) {

                    allResults.sort((a, b) => b.seeders - a.seeders);

                    return await finalize(allResults);

                }

            } catch (fallbackError) {

                console.error("[search] Ошибка fallback:", fallbackError.message);

                addError("Prowlarr", fallbackError);

            }

        }

    }

    // Если был явно выбран Prowlarr — не падаем на Jackett
    if (base === "prowlarr") {
        return { results: [], errors: searchErrors };
    }

    // 2. Fallback на Jackett
    const jackettTrackerList = (base === "jackett" || !pUrl || !pKey)
        ? trackerList
        : [];

    try {

        let allResults = [];

        if (jackettTrackerList.length === 0) {
            const response = await axios.get(
                `${jUrl}/api/v2.0/indexers/all/results`,
                { params: { apikey: jKey, Query: q }, timeout: 30000 }
            );
            allResults = response.data.Results || [];

        } else if (jackettTrackerList.length === 1) {

            console.log("[search] Searching SINGLE indexer: %s", jackettTrackerList[0]);
            const response = await axios.get(
                `${jUrl}/api/v2.0/indexers/${jackettTrackerList[0]}/results`,
                { params: { apikey: jKey, Query: q }, timeout: 30000 }
            );
            allResults = response.data.Results || [];

        } else {

            const requests = jackettTrackerList.map(id =>
                axios.get(
                    `${jUrl}/api/v2.0/indexers/${id}/results`,
                    { params: { apikey: jKey, Query: q }, timeout: 30000 }
                ).then(r => r.data.Results || []).catch(err => {
                    addError(id, err);
                    return [];
                })
            );
            const nested = await Promise.all(requests);
            for (const arr of nested) {
                allResults.push(...arr);
            }

        }

        const results = allResults
            .map(normalize)
            .sort((a, b) => b.seeders - a.seeders);

        return await finalize(results);

    }
    catch (error) {

        console.error("\n===== JACKETT ERROR =====");

        if (error.response) {

            console.error("Status:", error.response.status);
            console.error(error.response.data);

        } else {

            console.error(error.message);

        }

        console.error("=========================\n");

        const err = new Error(summarizeError(error, "Jackett не ответил"));
        err.searchErrors = searchErrors;
        throw err;

    }

}

app.get("/api/search", async (req, res) => {

    const query = (req.query.q || "").trim();

    if (!query) {
        return res.json([]);
    }

    const backend = req.query.backend || "";
    const trackers = (req.query.trackers || "").trim();
    const categories = (req.query.categories || "").trim();
    const resolveMagnets = req.query.resolveMagnets === "1" || req.query.resolveMagnets === "true";

    try {

        const payload = await executeSearch({ query, backend, trackers, categories, resolveMagnets });
        return res.json(payload);

    } catch (error) {

        return res.status(500).json({
            error: true,
            message: error.message || "Ошибка поиска",
            errors: error.searchErrors || []
        });

    }

});


// =============================
// FAVORITES (server-side storage)
// =============================

async function readFavoritesFile() {

    try {

        const raw = await fsp.readFile(FAVORITES_FILE, "utf8");

        const parsed = JSON.parse(raw);

        return Array.isArray(parsed) ? parsed : [];

    } catch (err) {

        if (err.code === "ENOENT") return [];

        console.error("readFavoritesFile error:", err);

        return [];

    }

}

async function writeFavoritesFile(list) {

    await fsp.mkdir(path.dirname(FAVORITES_FILE), { recursive: true });

    const tmp = `${FAVORITES_FILE}.tmp`;

    await fsp.writeFile(tmp, JSON.stringify(list, null, 2), "utf8");

    await fsp.rename(tmp, FAVORITES_FILE);

}

app.get("/api/favorites", async (req, res) => {

    try {

        const favorites = await readFavoritesFile();

        res.json({ favorites });

    } catch (err) {

        console.error("GET /api/favorites error:", err);

        res.status(500).json({ error: true, message: "Ошибка чтения избранного" });

    }

});

app.post("/api/favorites", async (req, res) => {

    try {

        const list = req.body && req.body.favorites;

        if (!Array.isArray(list)) {

            return res.status(400).json({ error: true, message: "favorites должен быть массивом" });

        }

        await writeFavoritesFile(list);

        res.json({ ok: true, count: list.length });

    } catch (err) {

        console.error("POST /api/favorites error:", err);

        res.status(500).json({ error: true, message: "Ошибка сохранения избранного" });

    }

});

// =============================
// HISTORY (server-side storage)
// =============================

async function readHistoryFile() {

    try {

        const raw = await fsp.readFile(HISTORY_FILE, "utf8");

        const parsed = JSON.parse(raw);

        return Array.isArray(parsed) ? parsed.slice(0, HISTORY_LIMIT) : [];

    } catch (err) {

        if (err.code === "ENOENT") return [];

        console.error("readHistoryFile error:", err);

        return [];

    }

}

async function writeHistoryFile(list) {

    await fsp.mkdir(path.dirname(HISTORY_FILE), { recursive: true });

    const trimmed = Array.isArray(list) ? list.slice(0, HISTORY_LIMIT) : [];

    const tmp = `${HISTORY_FILE}.tmp`;

    await fsp.writeFile(tmp, JSON.stringify(trimmed, null, 2), "utf8");

    await fsp.rename(tmp, HISTORY_FILE);

}

app.get("/api/history", async (req, res) => {

    try {

        const history = await readHistoryFile();

        res.json({ history });

    } catch (err) {

        console.error("GET /api/history error:", err);

        res.status(500).json({ error: true, message: "Ошибка чтения истории" });

    }

});

app.post("/api/history", async (req, res) => {

    try {

        const list = req.body && req.body.history;

        if (!Array.isArray(list)) {

            return res.status(400).json({ error: true, message: "history должен быть массивом" });

        }

        await writeHistoryFile(list);

        res.json({ ok: true, count: list.length });

    } catch (err) {

        console.error("POST /api/history error:", err);

        res.status(500).json({ error: true, message: "Ошибка сохранения истории" });

    }

});


// =============================
// SETTINGS (.env management)
// =============================

const SECRET_MASK = "••••••••";
const SENSITIVE_KEY_PARTS = ["API_KEY", "KEY", "TOKEN"];
const ALLOWED_ENV_KEYS = new Set([
    "PROWLARR_ENABLED",
    "PROWLARR_NAME",
    "PROWLARR_URL",
    "PROWLARR_API_KEY",
    "PROWLARR_ENABLED_2",
    "PROWLARR_NAME_2",
    "PROWLARR_URL_2",
    "PROWLARR_API_KEY_2",
    "JACKETT_ENABLED",
    "JACKETT_NAME",
    "JACKETT_URL",
    "JACKETT_API_KEY",
    "JACKETT_INDEXERS",
    "JACKETT_ENABLED_2",
    "JACKETT_NAME_2",
    "JACKETT_URL_2",
    "JACKETT_API_KEY_2",
    "JACKETT_INDEXERS_2",
    "TM_ENABLED",
    "TM_URL",
    "TM_API_KEY",
    "TG_ENABLED",
    "TG_BOT_TOKEN",
    "TG_ALLOWED_USERS",
    "TG_BACKEND",
    "TG_TRACKERS",
    "TG_SORT",
    "TG_PAGE_SIZE",
    "FLARESOLVERR_URL"
]);

function isSensitiveEnvKey(key) {
    const upper = String(key || "").toUpperCase();
    return SENSITIVE_KEY_PARTS.some(part => upper.includes(part));
}

// Read .env file and return parsed key-value pairs (mask sensitive keys)
app.get("/api/settings", (req, res) => {

    try {

        const envPath = path.join(__dirname, ".env");

        const content = fs.readFileSync(envPath, "utf-8");

        const settings = {};

        content.split("\n").forEach(line => {

            const trimmed = line.trim();

            if (!trimmed || trimmed.startsWith("#")) return;

            const eqIdx = trimmed.indexOf("=");

            if (eqIdx === -1) return;

            const key = trimmed.substring(0, eqIdx).trim();

            if (!ALLOWED_ENV_KEYS.has(key)) return;

            const rawValue = trimmed.substring(eqIdx + 1).trim();
            const sensitive = isSensitiveEnvKey(key);

            settings[key] = {
                value: sensitive && rawValue ? SECRET_MASK : rawValue,
                sensitive
            };

        });

        res.json({ ok: true, settings });

    } catch (err) {

        console.error("GET /api/settings error:", err);

        res.status(500).json({ ok: false, message: "Ошибка чтения .env" });

    }

});


function updateEnvSettings(newValues) {

    const sanitized = {};
    for (const [key, rawVal] of Object.entries(newValues || {})) {
        if (!ALLOWED_ENV_KEYS.has(key)) continue;
        const cleanVal = String(rawVal ?? "").replace(/[\r\n]+/g, "").trim();
        if (isSensitiveEnvKey(key) && cleanVal === SECRET_MASK) {
            continue;
        }
        sanitized[key] = cleanVal;
    }

    if (Object.keys(sanitized).length === 0) return;

    const envPath = path.join(__dirname, ".env");

    let content = "";

    try {

        content = fs.readFileSync(envPath, "utf-8");

    } catch (_) {

        content = "";

    }

    const lines = content.split("\n");

    const updated = new Set();

    const result = lines.map(line => {

        const trimmed = line.trim();

        if (!trimmed || trimmed.startsWith("#")) return line;

        const eqIdx = trimmed.indexOf("=");

        if (eqIdx === -1) return line;

        const key = trimmed.substring(0, eqIdx).trim();

        if (key in sanitized) {

            updated.add(key);

            return `${key}=${sanitized[key]}`;

        }

        return line;

    });

    for (const [key, value] of Object.entries(sanitized)) {

        if (!updated.has(key)) {

            result.push(`${key}=${value}`);

        }

    }

    fs.writeFileSync(envPath, result.join("\n") + "\n", "utf-8");

    for (const [key, value] of Object.entries(sanitized)) {

        process.env[key] = value;

    }

    magnetCache.clear();
    prowlarrIndexerMap.clear();
    syncTelegramBotConfig();

}

// Write updated .env file (preserves comments and structure)
app.post("/api/settings", (req, res) => {

    try {

        const newValues = req.body.settings;

        if (!newValues || typeof newValues !== "object") {

            return res.status(400).json({ ok: false, message: "Неверный формат данных" });

        }

        updateEnvSettings(newValues);

        res.json({ ok: true, message: "Настройки сохранены и применены" });

    } catch (err) {

        console.error("POST /api/settings error:", err);

        res.status(500).json({ ok: false, message: "Ошибка сохранения .env" });

    }

});


// =============================
// TORRENTMONITOR (proxy)
// =============================

app.get("/api/tm/torrents", async (req, res) => {

    const tmUrl = process.env.TM_URL;
    const tmKey = process.env.TM_API_KEY;

    if (!tmUrl || !tmKey) {

        return res.status(503).json({ ok: false, message: "TorrentMonitor не настроен (TM_URL / TM_API_KEY в .env)" });

    }

    try {

        const tmRes = await axios.get(`${tmUrl.replace(/\/+$/, "")}/api/torrents`, {

            headers: { Authorization: `Bearer ${tmKey}` },

            timeout: 15000,

            validateStatus: () => true

        });

        const data = tmRes.data || {};

        const ok = !!data.ok;

        if (!ok) {

            const bodyPreview = typeof data === "string" ? data.slice(0, 200) : JSON.stringify(data).slice(0, 200);

            console.error(`[tm] GET TM ответил ${tmRes.status}: ${bodyPreview}`);

        }

        return res.status(ok ? 200 : (tmRes.status || 500)).json(data);

    } catch (err) {

        console.error("GET /api/tm/torrents error:", err.message);

        return res.status(502).json({ ok: false, message: "Не удалось связаться с TorrentMonitor" });

    }

});

app.post("/api/tm/torrents", async (req, res) => {

    const tmUrl = process.env.TM_URL;
    const tmKey = process.env.TM_API_KEY;

    if (!tmUrl || !tmKey) {

        return res.status(503).json({ ok: false, message: "TorrentMonitor не настроен (TM_URL / TM_API_KEY в .env)" });

    }

    const url = req.body && req.body.url;

    const name = req.body && req.body.name;

    if (!url || typeof url !== "string" || !/^https?:\/\//i.test(url)) {

        return res.status(400).json({ ok: false, message: "Неверная ссылка на раздачу" });

    }

    try {

        const body = { url };

        if (name && typeof name === "string" && name.trim()) {

            body.name = name.trim();

        }

        const tmRes = await axios.post(`${tmUrl.replace(/\/+$/, "")}/api/torrents`, body, {

            headers: {

                Authorization: `Bearer ${tmKey}`,

                "Content-Type": "application/json"

            },

            timeout: 15000,

            validateStatus: () => true

        });

        const data = tmRes.data || {};

        const ok = !!data.ok;

        if (!ok) {

            const bodyPreview = typeof data === "string" ? data.slice(0, 200) : JSON.stringify(data).slice(0, 200);

            console.error(`[tm] TM ответил ${tmRes.status}: ${bodyPreview}`);

        }

        return res.status(ok ? 200 : (tmRes.status || 500)).json({

            ok,

            message: data.message || (ok ? "Раздача отправлена в TorrentMonitor" : "Ошибка TorrentMonitor"),

            data: data.data || null

        });

    } catch (err) {

        console.error("POST /api/tm/torrents error:", err.message);

        return res.status(502).json({ ok: false, message: "Не удалось связаться с TorrentMonitor" });

    }

});

// =============================
// SAVE .TORRENT INTO WATCH FOLDER (торрент-качалка)
// =============================

// Скачивание и валидация .torrent-файла по ссылке (с ручной обработкой редиректов)
async function fetchTorrentBuffer(url) {
    if (!isAllowedBackendUrl(url)) {
        return { ok: false, status: 403, message: "Запрещённый хост: скачивание разрешено только с настроенных серверов Prowlarr/Jackett" };
    }

    let currentUrl = url;
    let buf = null;

    for (let i = 0; i < 6; i++) {
        const dl = await axios.get(currentUrl, {
            responseType: "arraybuffer",
            timeout: 30000,
            maxRedirects: 0,
            headers: { "User-Agent": "TorrentSearch/1.0" },
            validateStatus: (s) => s >= 200 && s < 400
        });

        if (dl.status >= 300 && dl.status < 400) {
            const loc = dl.headers && dl.headers.location;
            if (!loc) {
                return { ok: false, status: 502, message: "Редирект без Location" };
            }
            if (/^magnet:/i.test(loc)) {
                return {
                    ok: false,
                    status: 422,
                    code: "magnet",
                    magnet: loc,
                    message: "Трекер отдаёт magnet-ссылку, а не .torrent файл (в Prowlarr для этого индексатора включены magnet-ссылки). Добавьте раздачу в качалку через кнопку magnet, либо отключите magnet-ссылки в Prowlarr."
                };
            }
            const nextUrl = new URL(loc, currentUrl).toString();
            if (!isAllowedRedirectUrl(nextUrl)) {
                return { ok: false, status: 403, message: "Заблокирован редирект на внутренний адрес" };
            }
            currentUrl = nextUrl;
            continue;
        }

        buf = Buffer.from(dl.data);
        break;
    }

    if (!buf) {
        return { ok: false, status: 502, message: "Не удалось получить данные по ссылке" };
    }

    if (buf.length > 0 && buf.length < 2048) {
        const head = buf.slice(0, 2048).toString("utf8").toLowerCase();
        if (head.includes("invalid torrent file") || (head.includes("<error") && head.includes("description"))) {
            return {
                ok: false,
                status: 502,
                message: "Индексатор не отдал .torrent файл (ошибка Prowlarr: Invalid torrent file contents). Проверьте аккаунт/сессию индексатора в Prowlarr."
            };
        }
    }

    if (buf.length < 8 || buf[0] !== 0x64 || buf.indexOf(Buffer.from("4:info")) === -1) {
        return { ok: false, status: 400, message: "По ссылке получен не .torrent файл" };
    }

    return { ok: true, buf };
}

function formatTorrentDownloadError(err) {
    let msg = "Не удалось скачать .torrent: " + summarizeError(err, "ошибка загрузки");

    if (err && err.response) {
        const status = err.response.status;
        const data = Buffer.isBuffer(err.response.data)
            ? err.response.data.toString("utf8")
            : String(err.response.data || "");
        const loc = String((err.response.headers && err.response.headers.location) || "");

        if (status === 500 && /invalid torrent file/i.test(data)) {
            msg = "Индексатор не отдал .torrent файл (ошибка Prowlarr: Invalid torrent file contents). Проверьте аккаунт/сессию индексатора в Prowlarr.";
        } else if (/^magnet:/i.test(loc)) {
            msg = "Трекер отдаёт magnet-ссылку, а не .torrent файл. Добавьте раздачу в качалку через кнопку magnet, либо отключите magnet-ссылки в Prowlarr для этого индексатора.";
        } else if (status >= 400) {
            msg = "Сервис скачивания вернул ошибку HTTP " + status + ". Проверьте индексатор в Prowlarr (возможно, требуется вход или обновление сессии).";
        }
    } else if (err && err.message && /magnet/i.test(err.message)) {
        msg = "Трекер отдаёт magnet-ссылку, а не .torrent файл. Добавьте раздачу в качалку через кнопку magnet, либо отключите magnet-ссылки в Prowlarr для этого индексатора.";
    }

    return msg;
}

app.get("/api/torrents/download", async (req, res) => {
    const url = req.query && req.query.url;
    const title = req.query && req.query.title;

    if (!url || typeof url !== "string" || !/^https?:\/\//i.test(url)) {
        return res.status(400).json({ ok: false, message: "Неверная ссылка на .torrent" });
    }

    const filename = sanitizeFilename(title);

    try {
        const result = await fetchTorrentBuffer(url);
        if (!result.ok) {
            return res.status(result.status || 502).json({
                ok: false,
                code: result.code,
                magnet: result.magnet,
                message: result.message
            });
        }

        res.setHeader("Content-Type", "application/x-bittorrent");
        res.setHeader(
            "Content-Disposition",
            `attachment; filename="torrent.torrent"; filename*=UTF-8''${encodeURIComponent(filename)}`
        );
        return res.send(result.buf);
    } catch (err) {
        console.error("GET /api/torrents/download error:", err.message);
        return res.status(502).json({ ok: false, message: formatTorrentDownloadError(err) });
    }
});

app.post("/api/torrents/save", async (req, res) => {

    const url = req.body && req.body.url;

    const title = req.body && req.body.title;

    if (!url || typeof url !== "string" || !/^https?:\/\//i.test(url)) {

        return res.status(400).json({ ok: false, message: "Неверная ссылка на .torrent" });

    }

    const filename = sanitizeFilename(title);

    try {

        const result = await fetchTorrentBuffer(url);
        if (!result.ok) {
            return res.status(result.status || 502).json({
                ok: false,
                code: result.code,
                magnet: result.magnet,
                message: result.message
            });
        }

        const watchDir = getWatchDir();
        await fsp.mkdir(watchDir, { recursive: true });

        const filePath = uniqueWatchPath(path.join(watchDir, filename));

        await fsp.writeFile(filePath, result.buf);

        console.log(`[watch] Сохранён .torrent: ${path.basename(filePath)} (${result.buf.length} байт)`);

        return res.json({

            ok: true,

            message: `Сохранено в папку: ${path.basename(filePath)}`,

            file: path.basename(filePath)

        });

    } catch (err) {

        console.error("POST /api/torrents/save error:", err.message);

        return res.status(502).json({ ok: false, message: formatTorrentDownloadError(err) });

    }

});

// =============================
// RESOLVE MAGNET LINK (on-demand)
// =============================

async function handleMagnetRequest(req, res) {
    const rawUrl = (req.method === "GET" ? req.query.url : req.body?.url) || "";
    const title = (req.method === "GET" ? req.query.title : req.body?.title) || "";

    if (!rawUrl || typeof rawUrl !== "string") {
        return res.status(400).json({ ok: false, message: "Не передан параметр url" });
    }

    const result = await resolveUrlToMagnet(rawUrl, title);

    return res.json({
        ok: result.resolved,
        magnet: result.magnet,
        resolved: result.resolved
    });
}

app.get("/api/magnet", handleMagnetRequest);
app.post("/api/magnet", handleMagnetRequest);

// =============================
// START SERVER
// =============================

const server = app.listen(PORT, "0.0.0.0", () => {

    console.log("");
    console.log("==================================");
    console.log(" Torrent Search");
    console.log("==================================");
    console.log(` Local: http://localhost:${PORT}`);
    console.log(` Search: http://localhost:${PORT}/api/search?q=test`);
    console.log(` Indexers: http://localhost:${PORT}/api/indexers`);
    console.log(` Favorites: ${FAVORITES_FILE}`);
    console.log(` History: ${HISTORY_FILE}`);
    console.log(` Watch folder (.torrent): ${getWatchDir()}`);
    console.log(` TorrentMonitor: ${process.env.TM_URL ? "настроен" : "НЕ настроен (укажите TM_URL/TM_API_KEY)"}`);

    const interfaces = os.networkInterfaces();

    for (const name of Object.keys(interfaces)) {

        for (const iface of interfaces[name] || []) {

            if (iface.family === "IPv4" && !iface.internal) {

                console.log(` LAN: http://${iface.address}:${PORT}`);

            }

        }

    }

    console.log("==================================");
    console.log("");

    // Call warmup after server starts
    warmupProwlarr();

    // Start Telegram bot if enabled in .env
    initTelegramBot({
        executeSearch,
        resolveUrlToMagnet,
        fetchTorrentBuffer,
        sanitizeFilename,
        getWatchDir,
        uniqueWatchPath,
        getIndexersList,
        getAvailableBackends,
        updateEnvSettings,
        readFavoritesFile,
        writeFavoritesFile,
        readHistoryFile,
        writeHistoryFile
    });

});

// Retry if port is temporarily in use (TIME_WAIT)
server.on("error", (err) => {

    if (err.code === "EADDRINUSE") {

        console.error(`Port ${PORT} is in use, retrying in 3s...`);

        setTimeout(() => {

            server.close();

            server.listen(PORT, "0.0.0.0");

        }, 3000);

    } else {

        console.error("Server error:", err);

    }

});