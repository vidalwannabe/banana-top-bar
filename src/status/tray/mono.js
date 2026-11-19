import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// One-color app icons (a white or black glyph, like Claude's or many
// Electron apps') are recolored with the bar's text color, the way symbolic
// icons are. Colored icons stay as they are.

const WHITE_EFFECT = 'banana-tray-mono-white';
const TINT_EFFECT = 'banana-tray-mono-tint';
// How different the channels of a pixel may be (0..255) and how much the
// brightness may vary across the icon, for it to count as one color.
const MAX_SATURATION = 28;
const MAX_LUMINANCE_SPREAD = 48;
const MIN_ALPHA = 40;

// RGBA or ARGB bytes -> whether the visible pixels share one color.
function looksMonochrome(bytes, stride, width, height, offsets) {
    const [ia, ir, ig, ib] = offsets;
    let lo = 255, hi = 0, seen = 0;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = y * stride + x * 4;
            if (bytes[i + ia] < MIN_ALPHA)
                continue;
            const r = bytes[i + ir], g = bytes[i + ig], b = bytes[i + ib];
            if (Math.max(r, g, b) - Math.min(r, g, b) > MAX_SATURATION)
                return false;
            const l = (r + g + b) / 3;
            lo = Math.min(lo, l);
            hi = Math.max(hi, l);
            seen++;
        }
    }
    return seen > 0 && hi - lo <= MAX_LUMINANCE_SPREAD;
}

// SNI IconPixmap entries: ARGB32 in network byte order.
export function pixmapIsMonochrome(pixmap) {
    if (!pixmap?.bytes)
        return false;
    const bytes = pixmap.bytes.get_data?.() ?? pixmap.bytes;
    return looksMonochrome(bytes, pixmap.width * 4, pixmap.width, pixmap.height, [0, 1, 2, 3]);
}

// A PNG or SVG file shown as the icon.
// Read each time: apps reuse a file name for a new picture (Chromium).
export function fileIsMonochrome(path) {
    return new Promise(resolve => {
        const file = Gio.File.new_for_path(path);
        file.read_async(0, null, (f, res) => {
            let stream;
            try {
                stream = f.read_finish(res);
            } catch {
                resolve(false);
                return;
            }
            GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, 48, 48, true, null, (s, r) => {
                try {
                    const pb = GdkPixbuf.Pixbuf.new_from_stream_finish(r);
                    stream.close(null);
                    if (!pb.has_alpha) {
                        resolve(false);
                        return;
                    }
                    const bytes = pb.read_pixel_bytes().get_data();
                    resolve(looksMonochrome(bytes, pb.rowstride, pb.width, pb.height, [3, 0, 1, 2]));
                } catch {
                    resolve(false);
                }
            });
        });
    });
}

// Turns the recoloring on or off for an St.Icon. While on, the tint follows
// the icon's text color (the bar's light or dark text).
export function setMonochrome(icon, on) {
    if (!on) {
        if (icon.get_effect(WHITE_EFFECT))
            icon.remove_effect_by_name(WHITE_EFFECT);
        if (icon.get_effect(TINT_EFFECT))
            icon.remove_effect_by_name(TINT_EFFECT);
        if (icon._bananaMonoId) {
            icon.disconnect(icon._bananaMonoId);
            icon._bananaMonoId = 0;
        }
        if (icon._bananaTintIdle) {
            GLib.source_remove(icon._bananaTintIdle);
            icon._bananaTintIdle = 0;
        }
        return;
    }
    if (!icon.get_effect(WHITE_EFFECT)) {
        // The effect added last runs first: the icon turns white, then the
        // white is tinted with the text color.
        icon.add_effect_with_name(TINT_EFFECT, new Clutter.ColorizeEffect());
        const white = new Clutter.BrightnessContrastEffect();
        white.set_brightness(1.0);
        icon.add_effect_with_name(WHITE_EFFECT, white);
        icon._bananaMonoId = icon.connect('style-changed', () => syncTint(icon));
        icon.connect('destroy', () => setMonochrome(icon, false));
    }
    syncTint(icon);
}

// Runs after the style change finished: a tint set while St recomputes the
// style does not redraw the effect's cached picture.
function syncTint(icon) {
    if (icon._bananaTintIdle)
        return;
    icon._bananaTintIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        icon._bananaTintIdle = 0;
        const effect = icon.get_effect(TINT_EFFECT);
        if (!effect)
            return GLib.SOURCE_REMOVE;
        try {
            effect.tint = icon.get_theme_node().get_foreground_color();
            effect.queue_repaint();
        } catch {}
        return GLib.SOURCE_REMOVE;
    });
}
