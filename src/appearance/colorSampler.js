import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';

// Reads several stage pixels from one screenshot_area capture of their bounds.
// Requests run one after another; each resolves to [{r, g, b} | null] or null.
export class ColorSampler {
    constructor() {
        this._shooter = new Shell.Screenshot();
        this._queue = Promise.resolve();
    }

    pickMany(points) {
        const result = this._queue.then(() => this._shoot(points));
        this._queue = result.catch(() => null);
        return result;
    }

    _shoot(points) {
        if (!this._shooter)
            return Promise.resolve(null);
        const pts = points.map(([x, y]) => [Math.round(x), Math.round(y)]);
        const x0 = Math.min(...pts.map(p => p[0]));
        const y0 = Math.min(...pts.map(p => p[1]));
        const x1 = Math.max(...pts.map(p => p[0]));
        const y1 = Math.max(...pts.map(p => p[1]));
        return new Promise(resolve => {
            try {
                const stream = Gio.MemoryOutputStream.new_resizable();
                this._shooter.screenshot_area(x0, y0, x1 - x0 + 1, y1 - y0 + 1, stream, (shooter, res) => {
                    try {
                        shooter.screenshot_area_finish(res);
                        stream.close(null);
                        const bytes = stream.steal_as_bytes();
                        const pb = GdkPixbuf.Pixbuf.new_from_stream(
                            Gio.MemoryInputStream.new_from_bytes(bytes), null);
                        // Scaled displays capture more pixels than the logical area.
                        const sx = pb.width / (x1 - x0 + 1);
                        const sy = pb.height / (y1 - y0 + 1);
                        const data = pb.read_pixel_bytes().get_data();
                        const n = pb.n_channels;
                        resolve(pts.map(([x, y]) => {
                            const px = Math.min(pb.width - 1, Math.floor((x - x0) * sx));
                            const py = Math.min(pb.height - 1, Math.floor((y - y0) * sy));
                            const i = py * pb.rowstride + px * n;
                            return {r: data[i], g: data[i + 1], b: data[i + 2]};
                        }));
                    } catch {
                        resolve(null);
                    }
                });
            } catch {
                resolve(null);
            }
        });
    }

    destroy() {
        this._shooter = null;
    }
}
