import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import St from 'gi://St';

export const PANEL_ICON_SIZE = 16;
const MAX_PIXMAP_SIDE = 1024;

export function scaleFactor() {
    return St.ThemeContext.get_for_stage(global.stage).scale_factor;
}

// Best SNI pixmap (a(iiay) Variant) for `size` device px: the smallest big enough,
// else the biggest. Returns {width, height, bytes} or null; pixels stay unpacked.
export function choosePixmap(pixmaps, size) {
    if (!pixmaps || pixmaps.get_type_string() !== 'a(iiay)')
        return null;
    const candidates = [];
    for (let i = 0; i < pixmaps.n_children(); i++) {
        const entry = pixmaps.get_child_value(i);
        const width = entry.get_child_value(0).get_int32();
        const height = entry.get_child_value(1).get_int32();
        if (width <= 0 || height <= 0 || width > MAX_PIXMAP_SIDE || height > MAX_PIXMAP_SIDE)
            continue;
        const data = entry.get_child_value(2);
        if (data.n_children() < width * height * 4)
            continue;
        candidates.push({width, height, data});
    }
    if (candidates.length === 0)
        return null;
    candidates.sort((a, b) => a.width * a.height - b.width * b.height);
    const best = candidates.find(c => Math.min(c.width, c.height) >= size) ??
        candidates[candidates.length - 1];
    return {width: best.width, height: best.height, bytes: best.data.get_data_as_bytes()};
}

// Network-order ARGB32 is Cogl's ARGB_8888 (not premultiplied): bytes go to the GPU as is.
export function pixmapToIcon(pixmaps, size) {
    const pixmap = choosePixmap(pixmaps, size);
    if (!pixmap)
        return null;
    const content = St.ImageContent.new_with_preferred_size(pixmap.width, pixmap.height);
    const coglContext = global.stage.context.get_backend().get_cogl_context();
    content.set_bytes(coglContext, pixmap.bytes, Cogl.PixelFormat.ARGB_8888,
        pixmap.width, pixmap.height, pixmap.width * 4);
    return content;
}

// Resolves SNI icon names: theme icons stay themed (symbolic ones follow the bar
// color); others are looked up in the item's IconThemePath.
export class IconResolver {
    constructor() {
        this._defaultTheme = null;
        this._themes = new Map(); // IconThemePath -> St.IconTheme
    }

    resolve(name, themePath, size) {
        if (!name)
            return null;
        if (name.startsWith('/'))
            return Gio.FileIcon.new(Gio.File.new_for_path(name));
        if (!this._defaultTheme)
            this._defaultTheme = new St.IconTheme();
        if (!themePath || this._defaultTheme.has_icon(name))
            return this._defaultTheme.has_icon(name) ? new Gio.ThemedIcon({name}) : null;

        let theme = this._themes.get(themePath);
        if (!theme) {
            theme = new St.IconTheme();
            theme.prepend_search_path(themePath);
            this._themes.set(themePath, theme);
        }
        const info = theme.lookup_icon(name, size, St.IconLookupFlags.GENERIC_FALLBACK);
        const file = info?.get_filename();
        return file ? Gio.FileIcon.new(Gio.File.new_for_path(file)) : null;
    }

    forget(themePath) {
        this._themes.delete(themePath);
    }

    destroy() {
        this._themes.clear();
        this._defaultTheme = null;
    }
}
