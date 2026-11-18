import Shell from 'gi://Shell';

// Reads the color of one stage pixel without blocking (Shell.Screenshot
// pick_color). One request at a time; resolves to {r, g, b} or null.
export class ColorSampler {
    constructor() {
        this._shooter = new Shell.Screenshot();
        this._pending = null;
    }

    pick(x, y) {
        if (this._pending)
            return this._pending;
        this._pending = new Promise(resolve => {
            try {
                this._shooter.pick_color(Math.round(x), Math.round(y), (shooter, res) => {
                    let color = null;
                    try {
                        // GJS drops the boolean of throwing finish functions on
                        // some versions and keeps it on others.
                        const out = shooter.pick_color_finish(res);
                        const c = Array.isArray(out) ? out.find(v => v && typeof v === 'object') : out;
                        if (c && typeof c === 'object')
                            color = {r: c.red, g: c.green, b: c.blue};
                    } catch {}
                    this._pending = null;
                    resolve(color);
                });
            } catch {
                this._pending = null;
                resolve(null);
            }
        });
        return this._pending;
    }

    destroy() {
        this._shooter = null;
    }
}
