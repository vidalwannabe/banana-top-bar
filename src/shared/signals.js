// Keeps track of signal connections so a module can drop all of them in
// disable(). Works with GObject signals and with Signals.addSignalMethods().
export class Connections {
    constructor() {
        this._list = [];
    }

    connect(object, signal, callback) {
        const id = object.connect(signal, callback);
        this._list.push([object, id]);
        return id;
    }

    connectAfter(object, signal, callback) {
        const id = object.connect_after(signal, callback);
        this._list.push([object, id]);
        return id;
    }

    // Disconnects everything connected on `object` through this tracker.
    disconnectObject(object) {
        this._list = this._list.filter(([o, id]) => {
            if (o !== object)
                return true;
            try {
                o.disconnect(id);
            } catch {}
            return false;
        });
    }

    disconnectAll() {
        for (const [object, id] of this._list.reverse()) {
            try {
                object.disconnect(id);
            } catch {}
        }
        this._list = [];
    }
}
