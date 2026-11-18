import GLib from 'gi://GLib';

// GLib timeouts and idles that can all be removed at once (disable()).
export class Timers {
    constructor() {
        this._ids = new Set();
        this._named = new Map();
    }

    timeout(ms, callback) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._ids.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._ids.add(id);
        return id;
    }

    idle(callback) {
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._ids.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._ids.add(id);
        return id;
    }

    remove(id) {
        if (id && this._ids.delete(id))
            GLib.source_remove(id);
    }

    // Runs `callback` once, `ms` after the last call with the same name.
    debounce(name, ms, callback) {
        this.remove(this._named.get(name));
        this._named.set(name, this.timeout(ms, () => {
            this._named.delete(name);
            callback();
        }));
    }

    // Runs `callback` once in an idle, however often it is called before.
    coalesce(name, callback) {
        if (this._named.has(name))
            return;
        this._named.set(name, this.idle(() => {
            this._named.delete(name);
            callback();
        }));
    }

    // Resolves like `promise`, or to `fallback` after `ms`, whichever is first.
    // Never rejects.
    race(promise, ms, fallback = false) {
        return new Promise(resolve => {
            let done = false;
            const finish = value => {
                if (done)
                    return;
                done = true;
                this.remove(id);
                resolve(value);
            };
            const id = this.timeout(ms, () => finish(fallback));
            Promise.resolve(promise).then(finish, () => finish(fallback));
        });
    }

    clear() {
        for (const id of this._ids)
            GLib.source_remove(id);
        this._ids.clear();
        this._named.clear();
    }
}
