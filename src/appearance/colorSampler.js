import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';

// Reads the color of several stage pixels with one capture: a single
// screenshot of the smallest area holding every point (Shell.Screenshot
// screenshot_area), decoded once. One request at a time; resolves to an
// array of {r, g, b} (null for points it could not read), or null.
export class ColorSampler {
    constructor() {
        this._shooter = new Shell.Screenshot();
        this._pending = null;
    }

    pickMany(points) {
        if (this._pending)
            return this._pending;
        const pts = points.map(([x, y]) => [Math.round(x), Math.round(y)]);
        const x0 = Math.min(...pts.map(p => p[0]));
        const y0 = Math.min(...pts.map(p => p[1]));
        const x1 = Math.max(...pts.map(p => p[0]));
        const y1 = Math.max(...pts.map(p => p[1]));
        this._pending = new Promise(resolve => {
            const done = value => {
                this._pending = null;
                resolve(value);
            };
            try {
                const stream = Gio.MemoryOutputStream.new_resizable();
                this._shooter.screenshot_area(x0, y0, x1 - x0 + 1, y1 - y0 + 1, stream, (shooter, res) => {
                    try {
                        shooter.screenshot_area_finish(res);
                        stream.close(null);
                        const bytes = stream.steal_as_bytes();
                        const pb = GdkPixbuf.Pixbuf.new_from_stream(
                            Gio.MemoryInputStream.new_from_bytes(bytes), null);
                        // The capture may be larger than the logical area
                        // (scaled displays): map points proportionally.
                        const sx = pb.width / (x1 - x0 + 1);
                        const sy = pb.height / (y1 - y0 + 1);
                        const data = pb.read_pixel_bytes().get_data();
                        const n = pb.n_channels;
                        done(pts.map(([x, y]) => {
                            const px = Math.min(pb.width - 1, Math.floor((x - x0) * sx));
                            const py = Math.min(pb.height - 1, Math.floor((y - y0) * sy));
                            const i = py * pb.rowstride + px * n;
                            return {r: data[i], g: data[i + 1], b: data[i + 2]};
                        }));
                    } catch {
                        done(null);
                    }
                });
            } catch {
                done(null);
            }
        });
        return this._pending;
    }

    destroy() {
        this._shooter = null;
    }
}
