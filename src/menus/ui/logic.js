// Pure helpers on plain MenuItems (no actors, no GLib), so they're unit-testable.
import {stripMnemonic, mnemonicOf} from '../model.js';

export const PATH_SEPARATOR = ' › ';

// Lower case, without accents, trimmed: 'Préférences…' -> 'preferences…'.
export function normalize(text) {
    return (text ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toLowerCase().trim();
}

// Label without mnemonic, accents, trailing dots or colons.
export function cleanLabel(label) {
    return normalize(stripMnemonic(label)).replace(/[.…:]+$/, '').trim();
}

export function isShown(item) {
    return !!item && item.visible !== false;
}

// Visible items with leading, trailing and repeated separators removed.
export function tidyItems(items) {
    const out = [];
    for (const item of items ?? []) {
        if (!isShown(item))
            continue;
        if (item.type === 'separator' && (!out.length || out.at(-1).type === 'separator'))
            continue;
        out.push(item);
    }
    while (out.length && out.at(-1).type === 'separator')
        out.pop();
    return out;
}

// Top-level menus worth a button: visible, not separators, with a label.
export function topLevelItems(root) {
    return (root ?? []).filter(i => isShown(i) && i.type !== 'separator' &&
        stripMnemonic(i.label).trim() !== '');
}

const HELP_LABELS = new Set([
    'help', '?', 'ajuda', 'hilfe', 'aide', 'ayuda', 'aiuto', 'hjalp', 'hjelp',
    'pomoc', 'napoveda', 'sugo', 'ohje', 'hulp', 'yardim', 'ajutor',
    'pomoč', 'справка', 'помощь', 'довідка', 'βοηθεια', '帮助', '幫助',
    'ヘルプ', '도움말', 'עזרה', 'مساعدة', 'bantuan', 'tulong', 'trợ giúp',
].map(normalize));

// Index of the app's Help menu in a list of top-level items, or -1.
export function findHelpIndex(items) {
    for (let i = (items ?? []).length - 1; i >= 0; i--) {
        if (HELP_LABELS.has(cleanLabel(items[i].label)))
            return i;
    }
    return -1;
}

const WINDOW_LABELS = new Set([
    'window', 'janela', 'fenster', 'fenetre', 'ventana', 'finestra', 'venster',
    'fonster', 'vindu', 'vindue', 'okno', 'ikkuna', 'ablak', 'fereastra', 'pencere',
    'окно', 'вікно', 'παραθυρο', '窗口', '視窗', 'ウインドウ', 'ウィンドウ', '창', 'חלון', 'نافذة',
].map(normalize));

// Index of the app's own Window menu in a list of top-level items, or -1.
export function findWindowIndex(items) {
    for (let i = (items ?? []).length - 1; i >= 0; i--) {
        if (WINDOW_LABELS.has(cleanLabel(items[i].label)))
            return i;
    }
    return -1;
}

const SPECIAL = {
    about: {
        ids: /(^|[.:/_-])about$/i,
        labels: /^(about|sobre|a propos|uber|acerca|informazioni|info su|om|o programie|o aplikaci|despre|over|tietoja|hakkinda|о программе|关于|關於)( |$)/,
    },
    preferences: {
        ids: /(^|[.:/_-])(preferences|prefs|settings)$/i,
        labels: /^(preferences|settings|preferencias|configuracoes|configuracion|ajustes|einstellungen|impostazioni|preferenze|instellingen|voorkeuren|installningar|innstillinger|indstillinger|ustawienia|predvolby|nastaveni|asetukset|parametres|настройки|параметры|首选项|设置|設定)$/,
    },
    newWindow: {
        ids: /(^|[.:/_-])(new-window|clone-window)$/i,
        labels: /^(new window|nova janela|nueva ventana)$/,
    },
};

// Finds the loaded About/Preferences item (`kind`: 'about' | 'preferences') by
// action, id or label, without aboutToShow calls.
export function findSpecialItem(root, kind, maxDepth = 3) {
    const spec = SPECIAL[kind];
    if (!spec)
        return null;
    let byLabel = null;
    const walk = (items, depth) => {
        for (const item of items ?? []) {
            if (!isShown(item) || item.type === 'separator')
                continue;
            if (item.type === 'submenu') {
                if (depth < maxDepth) {
                    const found = walk(item.children, depth + 1);
                    if (found)
                        return found;
                }
                continue;
            }
            if (spec.ids.test(item.action ?? '') || spec.ids.test(item.id ?? ''))
                return item;
            if (!byLabel && spec.labels.test(cleanLabel(item.label)))
                byLabel = item;
        }
        return null;
    };
    return walk(root, 0) ?? byLabel;
}

// Every activatable leaf as {path, item, enabled, accel}; loads lazy submenus with
// `load(item)` while depth < maxDepth and before `deadline`; `isCancelled()` stops it.
export async function collectEntries(roots, {
    load = null, maxDepth = 4, deadline = Infinity, now = () => Date.now(),
    isCancelled = () => false, maxEntries = 2000,
} = {}) {
    const out = [];
    const seen = new Set();
    const walk = async (items, path, depth, enabled) => {
        for (const item of items ?? []) {
            if (isCancelled() || out.length >= maxEntries)
                return;
            if (!isShown(item) || item.type === 'separator' || seen.has(item))
                continue;
            seen.add(item);
            const label = stripMnemonic(item.label).trim();
            const itemEnabled = enabled && item.enabled !== false;
            if (item.type === 'submenu') {
                if (depth >= maxDepth)
                    continue;
                if (!item.children?.length && load && now() < deadline) {
                    try {
                        await load(item);
                    } catch {}
                }
                await walk(item.children, label ? [...path, label] : path,
                    depth + 1, itemEnabled);
            } else if (label) {
                out.push({path: [...path, label], item, enabled: itemEnabled,
                    accel: item.accel ?? null});
            }
        }
    };
    await walk(roots, [], 0, true);
    return out;
}

// Entries whose path has every query word; ranked by leaf prefix, leaf, then path match.
export function filterEntries(entries, query, limit = 12) {
    const q = normalize(query);
    if (!q)
        return [];
    const words = q.split(/\s+/).filter(Boolean);
    const scored = [];
    entries.forEach((entry, index) => {
        const leaf = normalize(entry.path.at(-1));
        const full = normalize(entry.path.join(' '));
        if (!words.every(w => full.includes(w)))
            return;
        let score = 3;
        if (leaf.startsWith(q))
            score = 0;
        else if (words.every(w => leaf.includes(w)))
            score = leaf.split(/\s+/).some(part => part.startsWith(words[0])) ? 1 : 2;
        scored.push({entry, score, index});
    });
    scored.sort((a, b) => a.score - b.score || a.index - b.index);
    return scored.slice(0, limit).map(s => s.entry);
}

// How many menus fit in `available` px, leaving room for "»" (moreWidth) if not all do.
export function fitCount(widths, available, moreWidth) {
    const total = widths.reduce((a, b) => a + b, 0);
    if (total <= available)
        return widths.length;
    let used = moreWidth;
    let n = 0;
    while (n < widths.length && used + widths[n] <= available)
        used += widths[n++];
    return n;
}

// What typing `ch` does in an open menu: {index, activate} or null. A unique explicit
// mnemonic activates; several, or a first-letter match, only move the focus.
export function pickMnemonic(candidates, ch, current = -1) {
    const key = normalize(ch);
    if (!key)
        return null;
    const usable = candidates.map((c, i) => ({...c, i})).filter(c => c.sensitive !== false);
    let matches = usable.filter(c => c.mnemonic && normalize(c.mnemonic) === key);
    let explicit = true;
    if (!matches.length) {
        explicit = false;
        matches = usable.filter(c => normalize(stripMnemonic(c.label ?? '')).startsWith(key));
    }
    if (!matches.length)
        return null;
    if (explicit && matches.length === 1)
        return {index: matches[0].i, activate: true};
    const next = matches.find(c => c.i > current) ?? matches[0];
    return {index: next.i, activate: false};
}

// Changes when the top-level menus change, so the bar rebuilds only then.
export function rootSignature(items) {
    return (items ?? []).map(i =>
        `${i.id}\u0001${i.label}\u0001${i.enabled !== false}`).join('\u0002');
}

export {stripMnemonic, mnemonicOf};
