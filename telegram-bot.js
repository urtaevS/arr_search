import axios from "axios";
import path from "path";
import { promises as fsp } from "fs";
import { fetchTrackerDescription } from "./description-fetcher.js";

const SESSION_TTL_MS = 30 * 60 * 1000;

const MAIN_KEYBOARD = {
    keyboard: [
        [{ text: "🕘 История" }, { text: "⭐ Избранное" }],
        [{ text: "⚙️ Настройки" }]
    ],
    resize_keyboard: true,
    is_persistent: true
};

const SORT_LABELS = {
    seeders: "По сидам",
    date: "По дате",
    size: "По размеру"
};

let deps = null;
let activeToken = "";
let pollingActive = false;
let pollAbort = null;
let pollOffset = 0;

// chatId -> { query, results, createdAt }
const searchSessions = new Map();
// chatId -> { list, createdAt } (кеш индексов для открытого меню трекеров)
const trackerMenuCache = new Map();

function escapeHtml(str) {
    return String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function getPageSize() {
    const n = parseInt(process.env.TG_PAGE_SIZE || "5", 10);
    return [5, 8, 10].includes(n) ? n : 5;
}

function getSortBy() {
    const s = (process.env.TG_SORT || "seeders").trim();
    return SORT_LABELS[s] ? s : "seeders";
}

function sortResults(results, sortBy = getSortBy()) {
    if (!Array.isArray(results)) return [];
    return [...results].sort((a, b) => {
        if (sortBy === "date") {
            const da = a.publishDate ? new Date(a.publishDate).getTime() : 0;
            const db = b.publishDate ? new Date(b.publishDate).getTime() : 0;
            return db - da;
        }
        if (sortBy === "size") {
            return (b.sizeBytes || 0) - (a.sizeBytes || 0);
        }
        return (b.seeders || 0) - (a.seeders || 0);
    });
}

function favId(item) {
    return (item && (item.details || item.magnet || item.title)) || "";
}

function isFavoriteItem(list, item) {
    const id = favId(item);
    if (!id || !Array.isArray(list)) return false;
    return list.some(f => favId(f) === id);
}

function clipUtf8(str, maxBytes) {
    const buf = Buffer.from(String(str || ""), "utf8");
    if (buf.length <= maxBytes) return String(str || "");
    return buf.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD/g, "");
}

function compactMagnetForCopy(magnetUrl) {
    const raw = String(magnetUrl || "").trim();
    if (!raw || raw.length <= 256) return raw;

    try {
        const parsed = new URL(raw);
        const xt = parsed.searchParams.get("xt");
        if (!xt) return raw.slice(0, 256);

        let result = `magnet:?xt=${xt}`;
        const dn = parsed.searchParams.get("dn");
        const trackers = parsed.searchParams.getAll("tr");

        if (dn) {
            const dnPart = `&dn=${encodeURIComponent(dn)}`;
            if (result.length + dnPart.length <= 256) {
                result += dnPart;
            }
        }

        // Добавляем трекеры, которые помещаются в лимит Telegram CopyTextButton (256 символов)
        const sortedTrackers = [...trackers].sort((a, b) => a.length - b.length);
        for (const tr of sortedTrackers) {
            const trPart = `&tr=${encodeURIComponent(tr)}`;
            if (result.length + trPart.length <= 256) {
                result += trPart;
            }
        }

        return result;
    } catch (_) {
        return raw.slice(0, 256);
    }
}

async function resolveItemMagnet(item, timeoutMs = 4000) {
    if (!item) return "";
    if (item.magnet && /^magnet:/i.test(item.magnet)) return item.magnet;
    if (!item.torrent) return "";

    try {
        const res = await Promise.race([
            deps.resolveUrlToMagnet(item.torrent, item.title),
            new Promise(resolve => setTimeout(() => resolve(null), timeoutMs))
        ]);
        if (res && res.resolved && /^magnet:/i.test(res.magnet)) {
            item.magnet = res.magnet;
            return res.magnet;
        }
    } catch (_) {}

    return "";
}

function fixKeyboardLayout(text) {
    const en = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`";
    const ru = "йцукенгшщзхъфывапролджэячсмитьбюё";
    const hasEn = /[a-z]/i.test(text);
    const hasRu = /[а-яё]/i.test(text);

    if (hasEn && !hasRu) {
        const letters = text.replace(/[^a-z]/gi, "");
        if (letters.length >= 3 && (!/[aeiouy]/i.test(letters) || /[\[\];',.]/.test(text))) {
            return text.split("").map(ch => {
                const low = ch.toLowerCase();
                const idx = en.indexOf(low);
                if (idx === -1) return ch;
                const mapped = ru[idx];
                return ch !== low ? mapped.toUpperCase() : mapped;
            }).join("");
        }
    } else if (hasRu && !hasEn) {
        const letters = text.replace(/[^а-яё]/gi, "");
        if (letters.length >= 3 && !/[аеёиоуыэюя]/i.test(letters)) {
            return text.split("").map(ch => {
                const low = ch.toLowerCase();
                const idx = ru.indexOf(low);
                if (idx === -1) return ch;
                const mapped = en[idx];
                return ch !== low ? mapped.toUpperCase() : mapped;
            }).join("");
        }
    }
    return "";
}

function buildNoResultsMessage(query, errors, trackers) {
    const tips = [];
    const keyboard = [];

    if (trackers) {
        tips.push("• Поиск ограничен выбранными трекерами — попробуйте искать по всем.");
        keyboard.push([{ text: "🌐 Искать по всем трекерам", callback_data: `retryall:${clipUtf8(query, 48)}` }]);
    }

    const layoutFixed = fixKeyboardLayout(query);
    if (layoutFixed) {
        tips.push(`• Возможно, перепутана раскладка: <b>${escapeHtml(layoutFixed)}</b>`);
        keyboard.push([{ text: `🔍 Искать «${layoutFixed.slice(0, 28)}»`, callback_data: `retryq:${clipUtf8(layoutFixed, 48)}` }]);
    }

    const errText = (errors || []).map(e => `${e.indexer} ${e.message}`).join(" ").toLowerCase();
    if (/401|403|unauthorized|forbidden/.test(errText)) {
        tips.push("• Проверьте API-ключ или сессию трекера в Prowlarr/Jackett.");
    } else if (/enotfound|ehostunreach|econnrefused|таймаут|недоступ/.test(errText)) {
        tips.push("• Сервер индексатора недоступен — проверьте URL в настройках UI.");
    } else if (tips.length === 0) {
        tips.push("• Попробуйте сократить запрос (убрать год, качество или лишние слова).");
    }

    let text = `😔 Ничего не найдено по запросу: <b>${escapeHtml(query)}</b>`;
    if (errors && errors.length > 0) {
        const errLines = errors.slice(0, 5).map(e => `• ${escapeHtml(e.indexer)}: ${escapeHtml(e.message)}`);
        text += `\n\n⚠️ Ошибки:\n${errLines.join("\n")}`;
    }
    if (tips.length > 0) {
        text += `\n\n💡 <b>Что можно сделать:</b>\n${tips.join("\n")}`;
    }

    return {
        text,
        reply_markup: keyboard.length > 0 ? { inline_keyboard: keyboard } : undefined
    };
}

function formatDateRu(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString("ru-RU", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric"
    });
}

function getAllowedUsers() {
    const raw = process.env.TG_ALLOWED_USERS || "";
    return new Set(
        raw
            .split(/[,\s;]+/)
            .map(s => s.trim())
            .filter(Boolean)
    );
}

function isUserAllowed(userId) {
    const allowed = getAllowedUsers();
    if (allowed.size === 0) return false;
    return allowed.has(String(userId));
}

function cleanExpiredSessions() {
    const now = Date.now();
    for (const [chatId, session] of searchSessions.entries()) {
        if (now - session.createdAt > SESSION_TTL_MS) {
            searchSessions.delete(chatId);
        }
    }
}

async function tgCall(token, method, payload = {}, signal = null) {
    const url = `https://api.telegram.org/bot${token}/${method}`;
    try {
        const res = await axios.post(url, payload, {
            timeout: method === "getUpdates" ? 35000 : 15000,
            signal: signal || undefined
        });
        return res.data;
    } catch (err) {
        if (err.name !== "CanceledError" && err.code !== "ERR_CANCELED" && method !== "getUpdates") {
            console.error(`[tg] ${method} error:`, err?.response?.data || err.message);
        }
        throw err;
    }
}

async function tgSendDocument(token, chatId, filename, buffer, caption = "") {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    if (caption) form.append("caption", caption);
    const blob = new Blob([buffer], { type: "application/x-bittorrent" });
    form.append("document", blob, filename);

    const res = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
        method: "POST",
        body: form
    });
    if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Telegram sendDocument HTTP ${res.status}: ${text}`);
    }
    return res.json();
}

function buildPageView(session, page) {
    const pageSize = getPageSize();
    const { query, results } = session;
    const total = results.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    const start = safePage * pageSize;
    const slice = results.slice(start, start + pageSize);

    const lines = [
        `🔍 <b>${escapeHtml(query)}</b> — найдено: <b>${total}</b> (стр. ${safePage + 1}/${totalPages})`,
        ""
    ];

    const numRow1 = [];
    const numRow2 = [];

    slice.forEach((item, idx) => {
        const globalIdx = start + idx;
        const num = idx + 1;
        const title = escapeHtml((item.title || "Без названия").slice(0, 110));
        const meta = [];
        if (item.size) meta.push(`📦 ${escapeHtml(item.size)}`);
        meta.push(`▲ ${item.seeders ?? 0} / ▼ ${item.leechers ?? 0}`);
        if (item.tracker) meta.push(`🏷 ${escapeHtml(item.tracker)}`);
        const dateStr = formatDateRu(item.publishDate);
        if (dateStr) meta.push(`📅 ${dateStr}`);

        lines.push(`<b>${num}.</b> ${title}`);
        lines.push(`<blockquote>${meta.join(" · ")}</blockquote>`);
        lines.push("");

        const btn = { text: `${num}`, callback_data: `item:${globalIdx}:${safePage}` };
        if (idx < 5) numRow1.push(btn);
        else numRow2.push(btn);
    });

    const keyboard = [];
    if (numRow1.length > 0) keyboard.push(numRow1);
    if (numRow2.length > 0) keyboard.push(numRow2);

    if (totalPages > 1) {
        const navRow = [];
        if (safePage > 0) {
            navRow.push({ text: "⬅️", callback_data: `page:${safePage - 1}` });
        }
        navRow.push({ text: `${safePage + 1} / ${totalPages}`, callback_data: safePage > 0 ? "page:0" : "noop" });
        if (safePage < totalPages - 1) {
            navRow.push({ text: "➡️", callback_data: `page:${safePage + 1}` });
        }
        keyboard.push(navRow);
    }

    return {
        text: lines.join("\n").trim(),
        reply_markup: { inline_keyboard: keyboard }
    };
}

function buildItemView(item, index, page, favList = [], source = "search") {
    const lines = [
        `🎬 <b>${escapeHtml(item.title || "Без названия")}</b>`,
        ""
    ];
    if (item.tracker) lines.push(`🏷 <b>Трекер:</b> ${escapeHtml(item.tracker)}`);
    if (item.category) lines.push(`📁 <b>Категория:</b> ${escapeHtml(item.category)}`);
    if (item.size) lines.push(`📦 <b>Размер:</b> ${escapeHtml(item.size)}`);
    lines.push(`👥 <b>Пиры:</b> ▲ ${item.seeders ?? 0} / ▼ ${item.leechers ?? 0}`);
    const dateStr = formatDateRu(item.publishDate);
    if (dateStr) lines.push(`📅 <b>Дата:</b> ${dateStr}`);

    const isFav = isFavoriteItem(favList, item);
    const prefix = source === "fav" ? "f" : "";

    const row1 = [];
    if (item.magnet && /^magnet:/i.test(item.magnet)) {
        row1.push({ text: "🧲 Magnet", copy_text: { text: compactMagnetForCopy(item.magnet) } });
    } else if (item.torrent) {
        row1.push({ text: "🧲 Magnet", callback_data: `${prefix}mag:${index}:${page}` });
    }
    if (item.torrent) {
        row1.push({ text: "⬇️ .torrent", callback_data: `${prefix}dl:${index}` });
    }

    const row2 = [];
    if (item.torrent) {
        row2.push({ text: "💾 В папку", callback_data: `${prefix}save:${index}` });
    }
    if (item.details && /^https?:\/\//i.test(item.details)) {
        row2.push({ text: "📝 Описание", callback_data: `${prefix}desc:${index}:${page}` });
        row2.push({ text: "🌐 На трекер", url: item.details });
    }

    const row3 = [];
    if (source === "fav") {
        row3.push({ text: "🗑 Убрать из избранного", callback_data: `favdel:${index}:${page}` });
    } else {
        row3.push({
            text: isFav ? "★ В избранном" : "☆ В избранное",
            callback_data: `fav:${index}:${page}`
        });
    }

    const keyboard = [];
    if (row1.length > 0) keyboard.push(row1);
    if (row2.length > 0) keyboard.push(row2);
    if (row3.length > 0) keyboard.push(row3);
    keyboard.push([
        source === "fav"
            ? { text: "⬅️ Назад к избранному", callback_data: `favpage:${page}` }
            : { text: "⬅️ Назад к результатам", callback_data: `page:${page}` }
    ]);

    return {
        text: lines.join("\n"),
        reply_markup: { inline_keyboard: keyboard }
    };
}

function buildItemDescriptionView(item, index, page, source, descResult) {
    const prefix = source === "fav" ? "f" : "";
    const title = escapeHtml(item.title || "Без названия");
    const lines = [`<b>${title}</b>`, ""];

    if (!descResult.ok) {
        lines.push(`⚠️ ${escapeHtml(descResult.error || "Не удалось загрузить описание.")}`);
    } else {
        const maxLen = 2200;
        let text = descResult.description;
        if (text.length > maxLen) {
            text = text.slice(0, maxLen).trimEnd() + "…";
        }
        lines.push(escapeHtml(text));
    }

    const row = [{ text: "◀️ Назад к карточке", callback_data: `${prefix}deschide:${index}:${page}` }];
    if (item.details && /^https?:\/\//i.test(item.details)) {
        row.push({ text: "🌐 На трекер", url: item.details });
    }

    return {
        text: lines.join("\n"),
        reply_markup: { inline_keyboard: [row] }
    };
}

function buildFavPageView(favList, page = 0) {
    if (!Array.isArray(favList) || favList.length === 0) {
        return {
            text: "⭐ <b>Избранное пусто</b>\n\nДобавляйте раздачи кнопкой «☆ В избранное» в карточке результата.",
            reply_markup: undefined
        };
    }

    const pageSize = getPageSize();
    const total = favList.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    const start = safePage * pageSize;
    const slice = favList.slice(start, start + pageSize);

    const lines = [
        `⭐ <b>Избранное</b> — всего: <b>${total}</b> (стр. ${safePage + 1}/${totalPages})`,
        ""
    ];

    const numRow1 = [];
    const numRow2 = [];

    slice.forEach((item, idx) => {
        const globalIdx = start + idx;
        const num = idx + 1;
        const title = escapeHtml((item.title || "Без названия").slice(0, 110));
        const meta = [];
        if (item.size) meta.push(`📦 ${escapeHtml(item.size)}`);
        if (item.seeders != null) meta.push(`▲ ${item.seeders}`);
        if (item.tracker) meta.push(`🏷 ${escapeHtml(item.tracker)}`);

        lines.push(`<b>${num}.</b> ${title}`);
        if (meta.length > 0) lines.push(`<blockquote>${meta.join(" · ")}</blockquote>`);
        lines.push("");

        const btn = { text: `${num}`, callback_data: `fitem:${globalIdx}:${safePage}` };
        if (idx < 5) numRow1.push(btn);
        else numRow2.push(btn);
    });

    const keyboard = [];
    if (numRow1.length > 0) keyboard.push(numRow1);
    if (numRow2.length > 0) keyboard.push(numRow2);

    if (totalPages > 1) {
        const navRow = [];
        if (safePage > 0) navRow.push({ text: "⬅️", callback_data: `favpage:${safePage - 1}` });
        navRow.push({ text: `${safePage + 1} / ${totalPages}`, callback_data: safePage > 0 ? "favpage:0" : "noop" });
        if (safePage < totalPages - 1) navRow.push({ text: "➡️", callback_data: `favpage:${safePage + 1}` });
        keyboard.push(navRow);
    }

    return {
        text: lines.join("\n").trim(),
        reply_markup: { inline_keyboard: keyboard }
    };
}

function buildHistoryView(historyList) {
    if (!Array.isArray(historyList) || historyList.length === 0) {
        return {
            text: "🕘 <b>История поиска пуста</b>\n\nОтправьте любой запрос, чтобы начать поиск.",
            reply_markup: undefined
        };
    }

    const items = historyList.slice(0, 10);
    const lines = [
        `🕘 <b>История поиска</b> (последние ${items.length}):`,
        "Нажмите на запрос для повторного поиска:"
    ];

    const keyboard = [];
    items.forEach((entry, idx) => {
        const q = String(entry.query || "").trim();
        if (!q) return;
        keyboard.push([{ text: `🔍 ${q.slice(0, 50)}`, callback_data: `hist:${idx}` }]);
    });
    keyboard.push([{ text: "🗑 Очистить историю", callback_data: "histclear" }]);

    return {
        text: lines.join("\n"),
        reply_markup: { inline_keyboard: keyboard }
    };
}

function buildSettingsMainView() {
    const available = deps.getAvailableBackends();
    const currentBackend = (process.env.TG_BACKEND || "").trim() || (available[0]?.key || "prowlarr");
    const backendObj = available.find(b => b.key === currentBackend);
    const backendName = backendObj ? backendObj.name : currentBackend;

    const rawTrackers = (process.env.TG_TRACKERS || "").trim();
    const trackerCount = rawTrackers
        ? rawTrackers.split(",").map(s => s.trim()).filter(Boolean).length
        : 0;
    const trackersLabel = trackerCount > 0 ? `${trackerCount} выбрано` : "Все";

    const sortBy = getSortBy();
    const pageSize = getPageSize();

    const text =
        `⚙️ <b>Настройки Telegram-бота</b>\n\n` +
        `🔌 <b>Индексатор:</b> ${escapeHtml(backendName)}\n` +
        `🏷 <b>Трекеры:</b> ${escapeHtml(trackersLabel)}\n` +
        `↕️ <b>Сортировка:</b> ${escapeHtml(SORT_LABELS[sortBy])}\n` +
        `📄 <b>На странице:</b> ${pageSize}\n\n` +
        `<i>Изменения сразу сохраняются в .env</i>`;

    return {
        text,
        reply_markup: {
            inline_keyboard: [
                [{ text: `🔌 Индексатор: ${backendName}`, callback_data: "cfg:backend" }],
                [{ text: `🏷 Трекеры для поиска (${trackersLabel})`, callback_data: "cfg:trackers" }],
                [
                    { text: `↕️ ${SORT_LABELS[sortBy]}`, callback_data: "cfg:sort" },
                    { text: `📄 По ${pageSize} шт.`, callback_data: "cfg:pagesize" }
                ]
            ]
        }
    };
}

function buildBackendSelectView() {
    const available = deps.getAvailableBackends();
    const current = (process.env.TG_BACKEND || "").trim();

    if (available.length === 0) {
        return {
            text: "⚠️ Нет включённых индексаторов (Prowlarr / Jackett). Включите хотя бы один в веб-настройках.",
            reply_markup: { inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "cfg:main" }]] }
        };
    }

    const keyboard = available.map(b => ([
        {
            text: `${b.key === current ? "✅ " : ""}${b.name}`,
            callback_data: `cfg:setbackend:${b.key}`
        }
    ]));
    keyboard.push([{ text: "⬅️ Назад в настройки", callback_data: "cfg:main" }]);

    return {
        text: "🔌 <b>Выберите основной индексатор для Telegram:</b>",
        reply_markup: { inline_keyboard: keyboard }
    };
}

function buildTrackersSelectView(indexers) {
    const selectedSet = new Set(
        (process.env.TG_TRACKERS || "")
            .split(",")
            .map(s => s.trim())
            .filter(Boolean)
    );

    if (!Array.isArray(indexers) || indexers.length === 0) {
        return {
            text: "⚠️ Трекеры для выбранного индексатора не найдены.",
            reply_markup: { inline_keyboard: [[{ text: "⬅️ Назад в настройки", callback_data: "cfg:main" }]] }
        };
    }

    const keyboard = [];
    for (let i = 0; i < indexers.length; i += 2) {
        const row = [];
        for (const item of indexers.slice(i, i + 2)) {
            const id = String(item.id);
            const active = selectedSet.has(id);
            const label = `${active ? "✅" : "⬜"} ${(item.name || id).slice(0, 20)}`;
            row.push({ text: label, callback_data: `cfg:tr:${clipUtf8(id, 48)}` });
        }
        keyboard.push(row);
    }

    keyboard.push([
        { text: "✅ Выделить все", callback_data: "cfg:trall" },
        { text: "⬜ Сбросить (все)", callback_data: "cfg:trnone" }
    ]);
    keyboard.push([{ text: "⬅️ Назад в настройки", callback_data: "cfg:main" }]);

    const countInfo = selectedSet.size > 0
        ? `Выбрано: <b>${selectedSet.size}</b> из ${indexers.length}`
        : "Ничего не отмечено — <b>поиск идёт по всем трекерам</b>";

    return {
        text: `🏷 <b>Трекеры для поиска</b>\n${countInfo}`,
        reply_markup: { inline_keyboard: keyboard }
    };
}

async function addQueryToHistory(query) {
    const q = String(query || "").trim();
    if (!q || !deps.readHistoryFile || !deps.writeHistoryFile) return;
    try {
        const list = await deps.readHistoryFile();
        const lower = q.toLowerCase();
        const filtered = list.filter(h => String(h.query || "").toLowerCase() !== lower);
        filtered.unshift({ query: q, ts: Date.now() });
        await deps.writeHistoryFile(filtered);
    } catch (_) {}
}

async function runSearchAndSend(token, chatId, query, trackersOverride = null, editMessageId = null) {
    let msgId = editMessageId;
    if (!msgId) {
        const statusMsg = await tgCall(token, "sendMessage", {
            chat_id: chatId,
            text: `🔍 Ищу: <b>${escapeHtml(query)}</b>...`,
            parse_mode: "HTML",
            reply_markup: MAIN_KEYBOARD
        }).catch(() => null);
        msgId = statusMsg?.result?.message_id;
    }

    try {
        const backend = (process.env.TG_BACKEND || "").trim();
        const trackers = trackersOverride !== null
            ? trackersOverride
            : (process.env.TG_TRACKERS || "").trim();

        console.log(`[tg] Поиск "${query}" (chat=${chatId}, backend=${backend || "auto"}, trackers=${trackers || "all"})`);

        await addQueryToHistory(query);

        const { results, errors } = await deps.executeSearch({
            query,
            backend,
            trackers
        });

        const sorted = sortResults(results);
        console.log(`[tg] Найдено: ${sorted.length}, ошибок: ${errors ? errors.length : 0}`);

        cleanExpiredSessions();

        const deliverView = async (view) => {
            if (msgId) {
                try {
                    await tgCall(token, "editMessageText", {
                        chat_id: chatId,
                        message_id: msgId,
                        text: view.text,
                        parse_mode: "HTML",
                        reply_markup: view.reply_markup
                    });
                    return;
                } catch (_) {
                    // Fallback to sending a new message if edit failed
                }
            }
            await tgCall(token, "sendMessage", {
                chat_id: chatId,
                text: view.text,
                parse_mode: "HTML",
                reply_markup: view.reply_markup
            }).catch(() => {});
        };

        if (sorted.length === 0) {
            const noRes = buildNoResultsMessage(query, errors, trackers);
            await deliverView(noRes);
            return;
        }

        const session = { query, results: sorted, createdAt: Date.now() };
        searchSessions.set(chatId, session);

        const view = buildPageView(session, 0);
        await deliverView(view);
    } catch (err) {
        console.error("[tg] Ошибка поиска:", err.message);
        const failText = `❌ Ошибка поиска: ${escapeHtml(err.message)}`;
        if (msgId) {
            await tgCall(token, "editMessageText", {
                chat_id: chatId,
                message_id: msgId,
                text: failText,
                parse_mode: "HTML"
            }).catch(() => {});
        }
    }
}

async function handleMessage(token, msg) {
    if (!msg || !msg.chat || !msg.from) return;
    const chatId = msg.chat.id;
    const userId = msg.from.id;
    const text = (msg.text || "").trim();
    if (!text) return;

    if (!isUserAllowed(userId)) {
        const hasUsers = getAllowedUsers().size > 0;
        const reply = hasUsers
            ? `⛔ Нет доступа.\nВаш Telegram ID: <code>${userId}</code>`
            : `⛔ Доступ не настроен.\nДобавьте ваш Telegram ID в настройках UI: <code>${userId}</code>`;
        await tgCall(token, "sendMessage", {
            chat_id: chatId,
            text: reply,
            parse_mode: "HTML"
        }).catch(() => {});
        return;
    }

    if (text === "/start" || text === "/help") {
        await tgCall(token, "sendMessage", {
            chat_id: chatId,
            text:
                "🔍 <b>Torrent Search Bot</b>\n\n" +
                "Отправьте название фильма, сериала, игры или книги для поиска.\n" +
                "Используйте кнопки внизу для доступа к <b>Истории</b>, <b>Избранному</b> и <b>Настройкам</b>.",
            parse_mode: "HTML",
            reply_markup: MAIN_KEYBOARD
        }).catch(() => {});
        return;
    }

    if (text === "🕘 История" || text === "/history") {
        const historyList = await deps.readHistoryFile();
        const view = buildHistoryView(historyList);
        await tgCall(token, "sendMessage", {
            chat_id: chatId,
            text: view.text,
            parse_mode: "HTML",
            reply_markup: view.reply_markup || MAIN_KEYBOARD
        }).catch(() => {});
        return;
    }

    if (text === "⭐ Избранное" || text === "/favorites") {
        const favList = await deps.readFavoritesFile();
        const view = buildFavPageView(favList, 0);
        await tgCall(token, "sendMessage", {
            chat_id: chatId,
            text: view.text,
            parse_mode: "HTML",
            reply_markup: view.reply_markup || MAIN_KEYBOARD
        }).catch(() => {});
        return;
    }

    if (text === "⚙️ Настройки" || text === "/settings") {
        const view = buildSettingsMainView();
        await tgCall(token, "sendMessage", {
            chat_id: chatId,
            text: view.text,
            parse_mode: "HTML",
            reply_markup: view.reply_markup
        }).catch(() => {});
        return;
    }

    if (text.startsWith("/")) return;

    await runSearchAndSend(token, chatId, text);
}

async function handleItemAction(token, chatId, action, item, answer) {
    if (action === "mag") {
        await answer("Получаю magnet-ссылку...");
        let magnet = item.magnet && /^magnet:/i.test(item.magnet) ? item.magnet : "";
        if (!magnet && item.torrent) {
            const resolved = await deps.resolveUrlToMagnet(item.torrent, item.title);
            if (resolved && resolved.resolved && /^magnet:/i.test(resolved.magnet)) {
                magnet = resolved.magnet;
                item.magnet = magnet;
            }
        }
        if (!magnet) {
            await tgCall(token, "sendMessage", {
                chat_id: chatId,
                text: "❌ Не удалось получить magnet-ссылку для этой раздачи."
            }).catch(() => {});
            return;
        }
        await tgCall(token, "sendMessage", {
            chat_id: chatId,
            text: `🧲 <b>${escapeHtml(item.title || "Magnet")}</b>\n\n<code>${escapeHtml(magnet)}</code>`,
            parse_mode: "HTML"
        }).catch(() => {});
        return;
    }

    if (action === "dl") {
        if (!item.torrent) {
            await answer("Ссылка на .torrent отсутствует", true);
            return;
        }
        await answer("Скачиваю .torrent...");
        try {
            const result = await deps.fetchTorrentBuffer(item.torrent);
            if (!result.ok) {
                await tgCall(token, "sendMessage", {
                    chat_id: chatId,
                    text: `⚠️ ${escapeHtml(result.message || "Не удалось скачать .torrent")}`
                }).catch(() => {});
                return;
            }
            const filename = deps.sanitizeFilename(item.title);
            await tgSendDocument(token, chatId, filename, result.buf, item.title ? item.title.slice(0, 200) : "");
        } catch (err) {
            await tgCall(token, "sendMessage", {
                chat_id: chatId,
                text: `❌ Ошибка скачивания .torrent: ${escapeHtml(err.message)}`
            }).catch(() => {});
        }
        return;
    }

    if (action === "save") {
        if (!item.torrent) {
            await answer("Ссылка на .torrent отсутствует", true);
            return;
        }
        await answer("Сохраняю в папку...");
        try {
            const result = await deps.fetchTorrentBuffer(item.torrent);
            if (!result.ok) {
                await tgCall(token, "sendMessage", {
                    chat_id: chatId,
                    text: `⚠️ ${escapeHtml(result.message || "Не удалось сохранить .torrent")}`
                }).catch(() => {});
                return;
            }
            const watchDir = deps.getWatchDir();
            await fsp.mkdir(watchDir, { recursive: true });
            const filename = deps.sanitizeFilename(item.title);
            const filePath = deps.uniqueWatchPath(path.join(watchDir, filename));
            await fsp.writeFile(filePath, result.buf);
            await tgCall(token, "sendMessage", {
                chat_id: chatId,
                text: `💾 Сохранено в папку: <code>${escapeHtml(path.basename(filePath))}</code>`,
                parse_mode: "HTML"
            }).catch(() => {});
        } catch (err) {
            await tgCall(token, "sendMessage", {
                chat_id: chatId,
                text: `❌ Ошибка сохранения: ${escapeHtml(err.message)}`
            }).catch(() => {});
        }
    }
}

async function handleCallback(token, cb) {
    if (!cb || !cb.message || !cb.from) return;
    const chatId = cb.message.chat.id;
    const messageId = cb.message.message_id;
    const userId = cb.from.id;
    const data = cb.data || "";

    const answer = (text = "", showAlert = false) =>
        tgCall(token, "answerCallbackQuery", {
            callback_query_id: cb.id,
            text,
            show_alert: showAlert
        }).catch(() => {});

    if (!isUserAllowed(userId)) {
        await answer(`Нет доступа (ID: ${userId})`, true);
        return;
    }

    if (data === "noop") {
        await answer();
        return;
    }

    const editView = (view) =>
        tgCall(token, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: view.text,
            parse_mode: "HTML",
            reply_markup: view.reply_markup
        }).catch(() => {});

    // ---- Повторный поиск при пустых результатах ----
    if (data.startsWith("retryall:") || data.startsWith("retryq:")) {
        const isAll = data.startsWith("retryall:");
        const newQuery = data.slice(isAll ? 9 : 7).trim();
        if (!newQuery) return answer("Пустой запрос", true);
        await answer("Ищу...");
        await runSearchAndSend(token, chatId, newQuery, isAll ? "" : null, messageId);
        return;
    }

    // ---- История ----
    if (data.startsWith("hist:")) {
        const idx = parseInt(data.slice(5), 10);
        const list = await deps.readHistoryFile();
        const entry = list[idx];
        if (!entry || !entry.query) return answer("Запрос не найден", true);
        await answer(`Ищу: ${entry.query}`);
        await tgCall(token, "deleteMessage", {
            chat_id: chatId,
            message_id: messageId
        }).catch(() => {});
        await runSearchAndSend(token, chatId, entry.query);
        return;
    }

    if (data === "histclear") {
        await deps.writeHistoryFile([]);
        await answer("История очищена");
        await editView(buildHistoryView([]));
        return;
    }

    // ---- Избранное ----
    if (data.startsWith("favpage:")) {
        const page = parseInt(data.slice(8), 10) || 0;
        const favList = await deps.readFavoritesFile();
        await answer();
        await editView(buildFavPageView(favList, page));
        return;
    }

    if (data.startsWith("fitem:")) {
        const [, idxStr, pageStr] = data.split(":");
        const index = parseInt(idxStr, 10);
        const page = parseInt(pageStr, 10) || 0;
        const favList = await deps.readFavoritesFile();
        const item = favList[index];
        if (!item) return answer("Элемент не найден", true);
        await answer();
        await resolveItemMagnet(item, 4000);
        await editView(buildItemView(item, index, page, favList, "fav"));
        return;
    }

    if (data.startsWith("favdel:")) {
        const [, idxStr, pageStr] = data.split(":");
        const index = parseInt(idxStr, 10);
        const page = parseInt(pageStr, 10) || 0;
        const favList = await deps.readFavoritesFile();
        if (favList[index]) {
            favList.splice(index, 1);
            await deps.writeFavoritesFile(favList);
        }
        await answer("Удалено из избранного");
        await editView(buildFavPageView(favList, page));
        return;
    }

    if (data.startsWith("fmag:")) {
        const [, idxStr, pageStr] = data.split(":");
        const index = parseInt(idxStr, 10);
        const page = parseInt(pageStr, 10) || 0;
        const favList = await deps.readFavoritesFile();
        const item = favList[index];
        if (!item) return answer("Элемент не найден", true);
        const magnet = await resolveItemMagnet(item, 15000);
        if (!magnet) {
            await answer("❌ Не удалось получить magnet-ссылку", true);
            return;
        }
        await answer("Готово — нажмите 🧲 Magnet ещё раз для копирования", false);
        await editView(buildItemView(item, index, page, favList, "fav"));
        return;
    }

    if (data.startsWith("fdl:") || data.startsWith("fsave:")) {
        const [act, idxStr] = data.split(":");
        const index = parseInt(idxStr, 10);
        const favList = await deps.readFavoritesFile();
        const item = favList[index];
        if (!item) return answer("Элемент не найден", true);
        await handleItemAction(token, chatId, act.slice(1), item, answer);
        return;
    }

    if (data.startsWith("fdesc:") || data.startsWith("desc:")) {
        const isFav = data.startsWith("fdesc:");
        const [, idxStr, pageStr] = data.split(":");
        const index = parseInt(idxStr, 10);
        const page = parseInt(pageStr, 10) || 0;
        const currentSession = isFav ? null : searchSessions.get(chatId);
        const item = isFav
            ? (await deps.readFavoritesFile())[index]
            : currentSession?.results?.[index];
        if (!item) return answer("Элемент не найден", true);
        await answer("⏳ Загружаю описание...");
        const descResult = await fetchTrackerDescription(item.details);
        await editView(buildItemDescriptionView(item, index, page, isFav ? "fav" : "search", descResult));
        return;
    }

    if (data.startsWith("fdeschide:") || data.startsWith("deschide:")) {
        const isFav = data.startsWith("fdeschide:");
        const [, idxStr, pageStr] = data.split(":");
        const index = parseInt(idxStr, 10);
        const page = parseInt(pageStr, 10) || 0;
        const favList = await deps.readFavoritesFile();
        const currentSession = isFav ? null : searchSessions.get(chatId);
        const item = isFav ? favList[index] : currentSession?.results?.[index];
        if (!item) return answer("Элемент не найден", true);
        await answer();
        await editView(buildItemView(item, index, page, favList, isFav ? "fav" : "search"));
        return;
    }

    // ---- Настройки ----
    if (data === "cfg:main") {
        await answer();
        await editView(buildSettingsMainView());
        return;
    }

    if (data === "cfg:backend") {
        await answer();
        await editView(buildBackendSelectView());
        return;
    }

    if (data.startsWith("cfg:setbackend:")) {
        const key = data.slice(15);
        deps.updateEnvSettings({ TG_BACKEND: key, TG_TRACKERS: "" });
        trackerMenuCache.delete(chatId);
        await answer("Индексатор сохранён");
        await editView(buildSettingsMainView());
        return;
    }

    if (data === "cfg:sort") {
        const order = ["seeders", "date", "size"];
        const cur = getSortBy();
        const next = order[(order.indexOf(cur) + 1) % order.length];
        deps.updateEnvSettings({ TG_SORT: next });
        await answer(`Сортировка: ${SORT_LABELS[next]}`);
        await editView(buildSettingsMainView());
        return;
    }

    if (data === "cfg:pagesize") {
        const sizes = [5, 8, 10];
        const cur = getPageSize();
        const next = sizes[(sizes.indexOf(cur) + 1) % sizes.length];
        deps.updateEnvSettings({ TG_PAGE_SIZE: String(next) });
        await answer(`На странице: ${next}`);
        await editView(buildSettingsMainView());
        return;
    }

    if (data === "cfg:trackers") {
        await answer("Загружаю трекеры...");
        const backend = (process.env.TG_BACKEND || "").trim();
        const indexers = await deps.getIndexersList(backend);
        trackerMenuCache.set(chatId, { list: indexers, createdAt: Date.now() });
        await editView(buildTrackersSelectView(indexers));
        return;
    }

    if (data.startsWith("cfg:tr:") || data === "cfg:trall" || data === "cfg:trnone") {
        let cached = trackerMenuCache.get(chatId);
        if (!cached) {
            const backend = (process.env.TG_BACKEND || "").trim();
            const indexers = await deps.getIndexersList(backend);
            cached = { list: indexers, createdAt: Date.now() };
            trackerMenuCache.set(chatId, cached);
        }
        const indexers = cached.list || [];

        if (data === "cfg:trall") {
            const allIds = indexers.map(i => String(i.id)).join(",");
            deps.updateEnvSettings({ TG_TRACKERS: allIds });
            await answer("Выбраны все трекеры");
        } else if (data === "cfg:trnone") {
            deps.updateEnvSettings({ TG_TRACKERS: "" });
            await answer("Фильтр трекеров сброшен");
        } else {
            const id = data.slice(7);
            const selected = new Set(
                (process.env.TG_TRACKERS || "")
                    .split(",")
                    .map(s => s.trim())
                    .filter(Boolean)
            );
            if (selected.has(id)) selected.delete(id);
            else selected.add(id);
            deps.updateEnvSettings({ TG_TRACKERS: Array.from(selected).join(",") });
            await answer();
        }
        await editView(buildTrackersSelectView(indexers));
        return;
    }

    // ---- Действия с результатами текущего поиска ----
    const session = searchSessions.get(chatId);
    if (!session) {
        await answer("Результаты поиска устарели, повторите запрос", true);
        return;
    }
    session.createdAt = Date.now();

    const [action, arg1, arg2] = data.split(":");

    if (action === "page") {
        const page = parseInt(arg1, 10) || 0;
        await answer();
        await editView(buildPageView(session, page));
        return;
    }

    if (action === "item") {
        const index = parseInt(arg1, 10);
        const page = parseInt(arg2, 10) || 0;
        const item = session.results[index];
        if (!item) return answer("Раздача не найдена", true);
        const favList = await deps.readFavoritesFile();
        await answer();
        await resolveItemMagnet(item, 4000);
        await editView(buildItemView(item, index, page, favList, "search"));
        return;
    }

    if (action === "fav") {
        const index = parseInt(arg1, 10);
        const page = parseInt(arg2, 10) || 0;
        const item = session.results[index];
        if (!item) return answer("Раздача не найдена", true);
        const favList = await deps.readFavoritesFile();
        const id = favId(item);
        const existingIdx = favList.findIndex(f => favId(f) === id);
        if (existingIdx >= 0) {
            favList.splice(existingIdx, 1);
            await deps.writeFavoritesFile(favList);
            await answer("Убрано из избранного");
        } else {
            favList.unshift({ ...item, addedAt: Date.now() });
            await deps.writeFavoritesFile(favList);
            await answer("Добавлено в избранное ⭐");
        }
        await editView(buildItemView(item, index, page, favList, "search"));
        return;
    }

    if (action === "mag") {
        const index = parseInt(arg1, 10);
        const page = parseInt(arg2, 10) || 0;
        const item = session.results[index];
        if (!item) return answer("Раздача не найдена", true);
        const magnet = await resolveItemMagnet(item, 15000);
        if (!magnet) {
            await answer("❌ Не удалось получить magnet-ссылку", true);
            return;
        }
        const favList = await deps.readFavoritesFile();
        await answer("Готово — нажмите 🧲 Magnet ещё раз для копирования", false);
        await editView(buildItemView(item, index, page, favList, "search"));
        return;
    }

    if (action === "dl" || action === "save") {
        const index = parseInt(arg1, 10);
        const item = session.results[index];
        if (!item) return answer("Раздача не найдена", true);
        await handleItemAction(token, chatId, action, item, answer);
        return;
    }

    await answer();
}

async function pollLoop(token) {
    while (pollingActive && activeToken === token) {
        pollAbort = new AbortController();
        try {
            const res = await tgCall(
                token,
                "getUpdates",
                {
                    offset: pollOffset,
                    timeout: 25,
                    allowed_updates: ["message", "callback_query"]
                },
                pollAbort.signal
            );

            if (res && res.ok && Array.isArray(res.result)) {
                for (const upd of res.result) {
                    pollOffset = Math.max(pollOffset, upd.update_id + 1);
                    if (upd.message) {
                        handleMessage(token, upd.message).catch(e =>
                            console.error("[tg] handleMessage error:", e.message)
                        );
                    } else if (upd.callback_query) {
                        handleCallback(token, upd.callback_query).catch(e =>
                            console.error("[tg] handleCallback error:", e.message)
                        );
                    }
                }
            }
        } catch (err) {
            if (err.name === "CanceledError" || err.code === "ERR_CANCELED") {
                break;
            }
            const status = err?.response?.status;
            if (status === 401 || status === 404) {
                console.error("[tg] Неверный TG_BOT_TOKEN, polling остановлен");
                pollingActive = false;
                activeToken = "";
                break;
            }
            console.warn("[tg] getUpdates ошибка:", err.message);
            await new Promise(r => setTimeout(r, 3000));
        }
    }
}

export function stopTelegramBot() {
    pollingActive = false;
    activeToken = "";
    if (pollAbort) {
        try { pollAbort.abort(); } catch (_) {}
        pollAbort = null;
    }
}

export function syncTelegramBotConfig() {
    if (!deps) return;

    const enabled = process.env.TG_ENABLED === "true" || process.env.TG_ENABLED === "1";
    const token = (process.env.TG_BOT_TOKEN || "").trim();

    if (!enabled || !token) {
        if (pollingActive) {
            console.log("[tg] Бот остановлен");
        }
        stopTelegramBot();
        return;
    }

    if (pollingActive && activeToken === token) {
        return;
    }

    stopTelegramBot();
    activeToken = token;
    pollingActive = true;
    pollOffset = 0;

    console.log("[tg] Telegram-бот запущен (long polling)");
    pollLoop(token);
}

export function initTelegramBot(dependencies) {
    deps = dependencies;
    syncTelegramBotConfig();
}
