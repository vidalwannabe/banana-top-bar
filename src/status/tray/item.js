import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';
import {dbusCall, isCancelled, ITEM_IFACE} from './dbus.js';

const REFRESH_DELAY = 80; // ms; coalesces bursts of New* signals

// The D-Bus side of one StatusNotifierItem: reads its properties, follows
// its signals and calls its methods. Never throws into the caller; failures
// are logged and the item keeps its last known state.
//
// Signals (JS): 'ready' (first properties arrived), 'changed', 'vanished'.
export class StatusNotifierItem extends Signals.EventEmitter {
    constructor(connection, busName, objectPath, log) {
        super();
        this._connection = connection;
        this.busName = busName; // as registered (may be a well-known name)
        this.objectPath = objectPath;
        this._log = log;
        this._uniqueName = busName.startsWith(':') ? busName : null;
        this._cancellable = new Gio.Cancellable();
        this._signalIds = [];
        this._refreshId = 0;
        this._fetching = false;
        this._dirty = false;
        this._destroyed = false;
        this.ready = false;
        this.hasActivate = true; // until introspection says otherwise
        this.props = {
            id: '', category: '', title: '', status: 'Active',
            iconName: '', iconPixmap: null,
            attentionIconName: '', attentionIconPixmap: null,
            iconThemePath: '', itemIsMenu: false, menu: null,
            tooltipTitle: '', tooltipText: '',
        };
        this._start();
    }

    get uniqueName() {
        return this._uniqueName ?? this.busName;
    }

    async _start() {
        try {
            if (!this._uniqueName) {
                const reply = await dbusCall(this._connection, 'org.freedesktop.DBus',
                    '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetNameOwner',
                    new GLib.Variant('(s)', [this.busName]), '(s)', this._cancellable);
                [this._uniqueName] = reply.deep_unpack();
            }
            if (this._destroyed)
                return;
            this._subscribe();
            this._introspect();
            await this._fetch();
        } catch (e) {
            if (!isCancelled(e))
                this._log.warn(`status item ${this.busName}${this.objectPath} unavailable:`, e.message);
        }
    }

    _subscribe() {
        const onSignal = (_c, _sender, _path, _iface, signal, params) => {
            try {
                this._onSignal(signal, params);
            } catch (e) {
                this._log.error(e);
            }
        };
        this._signalIds.push(this._connection.signal_subscribe(this._uniqueName,
            ITEM_IFACE, null, this.objectPath, null, Gio.DBusSignalFlags.NONE, onSignal));
        this._signalIds.push(this._connection.signal_subscribe(this._uniqueName,
            'org.freedesktop.DBus.Properties', 'PropertiesChanged', this.objectPath,
            ITEM_IFACE, Gio.DBusSignalFlags.NONE, () => this._queueRefresh()));
    }

    _onSignal(signal, params) {
        if (signal === 'NewStatus' && params?.get_type_string() === '(s)') {
            const [status] = params.deep_unpack();
            if (status !== this.props.status) {
                this.props.status = status;
                this._changed();
            }
            return;
        }
        if (signal.startsWith('New') || signal.startsWith('XAyatana'))
            this._queueRefresh();
    }

    // Tells whether the item implements Activate. libappindicator items do
    // not list it; for them a left click opens the menu.
    async _introspect() {
        try {
            const reply = await dbusCall(this._connection, this._uniqueName, this.objectPath,
                'org.freedesktop.DBus.Introspectable', 'Introspect', null, '(s)',
                this._cancellable);
            const [xml] = reply.deep_unpack();
            const iface = Gio.DBusNodeInfo.new_for_xml(xml).lookup_interface(ITEM_IFACE);
            if (iface)
                this.hasActivate = iface.lookup_method('Activate') !== null;
        } catch {
            // Keep assuming Activate exists; a failing call corrects it.
        }
    }

    _queueRefresh() {
        if (this._refreshId || this._destroyed)
            return;
        this._refreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REFRESH_DELAY, () => {
            this._refreshId = 0;
            this._fetch();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _fetch() {
        if (this._fetching) {
            this._dirty = true;
            return;
        }
        this._fetching = true;
        try {
            const reply = await dbusCall(this._connection, this._uniqueName, this.objectPath,
                'org.freedesktop.DBus.Properties', 'GetAll',
                new GLib.Variant('(s)', [ITEM_IFACE]), '(a{sv})', this._cancellable);
            if (this._destroyed)
                return;
            this._parse(reply.get_child_value(0));
            if (!this.ready) {
                this.ready = true;
                this.emit('ready');
            } else {
                this._changed();
            }
        } catch (e) {
            if (isCancelled(e) || this._destroyed)
                return;
            if (e.matches?.(Gio.DBusError, Gio.DBusError.SERVICE_UNKNOWN) ||
                e.matches?.(Gio.DBusError, Gio.DBusError.NAME_HAS_NO_OWNER))
                this.emit('vanished');
            else
                this._log.warn(`reading status item ${this.busName} failed:`, e.message);
        } finally {
            this._fetching = false;
            if (this._dirty && !this._destroyed) {
                this._dirty = false;
                this._queueRefresh();
            }
        }
    }

    _parse(dict) {
        const p = this.props;
        const str = v => (v && v.get_type_string() === 's' ? v.get_string()[0] : '');
        for (let i = 0; i < dict.n_children(); i++) {
            const entry = dict.get_child_value(i);
            const key = entry.get_child_value(0).get_string()[0];
            const value = entry.get_child_value(1).get_variant();
            try {
                switch (key) {
                case 'Id': p.id = str(value); break;
                case 'Category': p.category = str(value); break;
                case 'Title': p.title = str(value); break;
                case 'Status': p.status = str(value) || 'Active'; break;
                case 'IconName': p.iconName = str(value); break;
                case 'IconPixmap': p.iconPixmap = value; break;
                case 'AttentionIconName': p.attentionIconName = str(value); break;
                case 'AttentionIconPixmap': p.attentionIconPixmap = value; break;
                case 'IconThemePath': p.iconThemePath = str(value); break;
                case 'ItemIsMenu':
                    p.itemIsMenu = value.get_type_string() === 'b' && value.get_boolean();
                    break;
                case 'Menu': {
                    const t = value.get_type_string();
                    const path = t === 'o' || t === 's' ? value.get_string()[0] : '';
                    p.menu = path && path !== '/' && GLib.Variant.is_object_path(path) ? path : null;
                    break;
                }
                case 'ToolTip':
                    if (value.get_type_string() === '(sa(iiay)ss)') {
                        p.tooltipTitle = value.get_child_value(2).get_string()[0];
                        p.tooltipText = stripMarkup(value.get_child_value(3).get_string()[0]);
                    }
                    break;
                }
            } catch (e) {
                this._log.warn(`bad ${key} from ${this.busName}:`, e.message);
            }
        }
    }

    _changed() {
        if (!this._destroyed && this.ready)
            this.emit('changed');
    }

    // Calls a method on the item. Resolves to true on success.
    async call(method, params) {
        if (this._destroyed || !this._uniqueName)
            return false;
        try {
            await dbusCall(this._connection, this._uniqueName, this.objectPath,
                ITEM_IFACE, method, params, null, this._cancellable);
            return true;
        } catch (e) {
            if (!isCancelled(e)) {
                if (method === 'Activate')
                    this.hasActivate = false;
                this._log.debug(`${method} on ${this.busName} failed:`, e.message);
            }
            return false;
        }
    }

    activate(x, y) {
        return this.call('Activate', new GLib.Variant('(ii)', [x, y]));
    }

    secondaryActivate(x, y) {
        return this.call('SecondaryActivate', new GLib.Variant('(ii)', [x, y]));
    }

    contextMenu(x, y) {
        return this.call('ContextMenu', new GLib.Variant('(ii)', [x, y]));
    }

    scroll(delta, orientation) {
        return this.call('Scroll', new GLib.Variant('(is)', [delta, orientation]));
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._cancellable.cancel();
        if (this._refreshId) {
            GLib.source_remove(this._refreshId);
            this._refreshId = 0;
        }
        for (const id of this._signalIds) {
            try {
                this._connection.signal_unsubscribe(id);
            } catch {}
        }
        this._signalIds = [];
    }
}

function stripMarkup(text) {
    return (text ?? '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
        .replace(/&amp;/g, '&')
        .trim();
}
