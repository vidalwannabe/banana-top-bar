import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';

// Asynchronous wallpaper loading and brightness of the strip under the bar.
// Only gi:// imports, so this file can be tested with plain gjs.

// Width the wallpaper is decoded at; enough to average a strip.
const DECODE_WIDTH = 320;

function readContents(file, cancellable) {
    return new Promise((resolve, reject) => {
        file.load_contents_async(cancellable, (f, res) => {
            try {
                const [, bytes] = f.load_contents_finish(res);
                resolve(bytes);
            } catch (e) {
                reject(e);
            }
        });
    });
}

function openStream(file, cancellable) {
    return new Promise((resolve, reject) => {
        file.read_async(GLib.PRIORITY_DEFAULT, cancellable, (f, res) => {
            try {
                resolve(f.read_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function decodeStream(stream, cancellable) {
    return new Promise((resolve, reject) => {
        GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, DECODE_WIDTH, -1, true,
            cancellable, (_o, res) => {
                try {
                    resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
    });
}

// GNOME slideshow / dynamic wallpapers are XML files that list images. The
// first <file> (or <size> inside it) is close enough for a brightness guess.
export function firstImageFromXml(text, baseFile) {
    const m = /<(?:file|size)[^>]*>\s*([^<\s][^<]*?)\s*<\/(?:file|size)>/.exec(text);
    if (!m)
        return null;
    const path = m[1];
    if (path.startsWith('/'))
        return Gio.File.new_for_path(path);
    if (/^[a-z]+:\/\//i.test(path))
        return Gio.File.new_for_uri(path);
    return baseFile.get_parent()?.resolve_relative_path(path) ?? null;
}

// Resolves to a downscaled GdkPixbuf.Pixbuf, or throws. Never blocks the
// main loop: every read and the decode run asynchronously.
export async function loadWallpaper(uri, cancellable) {
    let file = Gio.File.new_for_uri(uri);
    if (/\.xml$/i.test(uri)) {
        const bytes = await readContents(file, cancellable);
        const text = new TextDecoder().decode(bytes);
        file = firstImageFromXml(text, file);
        if (!file)
            throw new Error(`no image listed in ${uri}`);
    }
    const stream = await openStream(file, cancellable);
    try {
        return await decodeStream(stream, cancellable);
    } finally {
        stream.close_async(GLib.PRIORITY_LOW, null, (s, res) => {
            try {
                s.close_finish(res);
            } catch {}
        });
    }
}

// Which rows and columns of the image end up under the strip at the top of
// the monitor, following org.gnome.desktop.background picture-options.
// Returns null when the strip shows only the background color.
export function stripRegion(imgW, imgH, monW, monH, stripH, options) {
    stripH = Math.max(1, stripH);
    switch (options) {
    case 'stretched':
    case 'wallpaper':
        return {x: 0, y: 0, width: imgW, height: Math.max(1, Math.round(imgH * stripH / monH))};
    case 'scaled': {
        const s = Math.min(monW / imgW, monH / imgH);
        const top = (monH - imgH * s) / 2;
        if (top >= stripH)
            return null;
        const rows = Math.max(1, Math.round((stripH - top) / s));
        return {x: 0, y: 0, width: imgW, height: Math.min(imgH, rows)};
    }
    default: { // zoom, spanned, centered: the image covers the monitor
        const s = Math.max(monW / imgW, monH / imgH);
        const visW = monW / s;
        const visH = monH / s;
        const x = Math.max(0, Math.floor((imgW - visW) / 2));
        const y = Math.max(0, Math.floor((imgH - visH) / 2));
        return {
            x,
            y,
            width: Math.max(1, Math.min(imgW - x, Math.round(visW))),
            height: Math.max(1, Math.min(imgH - y, Math.round(stripH / s))),
        };
    }
    }
}

// Average color and perceived lightness (Rec. 601 luma of the gamma-encoded
// values, 0..1) of a region of a pixbuf.
export function averageRegion(pixbuf, region) {
    const bytes = pixbuf.read_pixel_bytes().toArray();
    const stride = pixbuf.get_rowstride();
    const nch = pixbuf.get_n_channels();
    const alpha = pixbuf.get_has_alpha();
    let r = 0, g = 0, b = 0, n = 0;
    const y2 = Math.min(pixbuf.get_height(), region.y + region.height);
    const x2 = Math.min(pixbuf.get_width(), region.x + region.width);
    for (let y = region.y; y < y2; y++) {
        for (let x = region.x; x < x2; x++) {
            const i = y * stride + x * nch;
            const a = alpha ? bytes[i + 3] / 255 : 1;
            if (a === 0)
                continue;
            r += bytes[i] * a;
            g += bytes[i + 1] * a;
            b += bytes[i + 2] * a;
            n += a;
        }
    }
    if (n === 0)
        return null;
    const color = {r: r / n, g: g / n, b: b / n};
    return {color, lightness: (0.299 * color.r + 0.587 * color.g + 0.114 * color.b) / 255};
}
