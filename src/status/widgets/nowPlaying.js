// Now Playing: the current MPRIS title, with track info and playback controls in its menu.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {CSS_PREFIX, Widget, addToPanel} from './util.js';
import {addTooltip} from '../../shared/tooltip.js';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const ROOT_IFACE = 'org.mpris.MediaPlayer2';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';
const MAX_TITLE_CHARS = 28;

function truncate(text, n) {
    return text.length > n ? `${text.slice(0, n - 1)}…` : text;
}

// One player on the bus: its playback status and metadata, kept current.
class Player {
    constructor(busName, onChange) {
        this.busName = busName;
        this.status = 'Stopped';
        this.title = '';
        this.artist = '';
        this.artUrl = '';
        this._onChange = onChange;
        this._cancellable = new Gio.Cancellable();
        this._signalId = Gio.DBus.session.signal_subscribe(busName, PROPS_IFACE,
            'PropertiesChanged', MPRIS_PATH, PLAYER_IFACE, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _sig, params) => {
                try {
                    const [, changed] = params.deepUnpack();
                    this._apply(changed);
                } catch (e) {
                    console.warn('[Banana Top Bar:now-playing]', e.message);
                }
            });
        this.canRaise = false;
        this.desktopEntry = '';
        this.pid = 0;
        Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'GetConnectionUnixProcessID', new GLib.Variant('(s)', [busName]), new GLib.VariantType('(u)'),
            Gio.DBusCallFlags.NONE, 3000, this._cancellable, (conn, res) => {
                try {
                    [this.pid] = conn.call_finish(res).deepUnpack();
                } catch {}
            });
        Gio.DBus.session.call(busName, MPRIS_PATH, PROPS_IFACE, 'GetAll',
            new GLib.Variant('(s)', [ROOT_IFACE]), new GLib.VariantType('(a{sv})'),
            Gio.DBusCallFlags.NONE, 3000, this._cancellable, (conn, res) => {
                try {
                    const [props] = conn.call_finish(res).deepUnpack();
                    this.canRaise = !!props.CanRaise?.deepUnpack();
                    this.desktopEntry = String(props.DesktopEntry?.deepUnpack() ?? '');
                } catch {}
            });
        Gio.DBus.session.call(busName, MPRIS_PATH, PROPS_IFACE, 'GetAll',
            new GLib.Variant('(s)', [PLAYER_IFACE]), new GLib.VariantType('(a{sv})'),
            Gio.DBusCallFlags.NONE, 3000, this._cancellable, (conn, res) => {
                try {
                    const [props] = conn.call_finish(res).deepUnpack();
                    this._apply(props);
                } catch {}
            });
    }

    _apply(props) {
        if (props.PlaybackStatus)
            this.status = props.PlaybackStatus.deepUnpack();
        if (props.Metadata) {
            const meta = props.Metadata.deepUnpack();
            const get = key => meta[key]?.deepUnpack?.() ?? meta[key];
            this.title = String(get('xesam:title') ?? '');
            const artist = get('xesam:artist');
            this.artist = Array.isArray(artist) ? artist.join(', ') : String(artist ?? '');
            this.artUrl = String(get('mpris:artUrl') ?? '');
        }
        this._onChange();
    }

    // Brings the player to the front: MPRIS Raise, else its desktop app.
    raise() {
        // The Shell focuses the player's window itself: Wayland ignores an
        // app's own Raise (focus stealing prevention).
        const app = this._app();
        const windows = app?.get_windows() ?? [];
        if (windows.length) {
            Main.activateWindow(windows[0]);
            return;
        }
        if (app) {
            app.activate();
            return;
        }
        Gio.DBus.session.call(this.busName, MPRIS_PATH, ROOT_IFACE, 'Raise', null, null,
            Gio.DBusCallFlags.NONE, 3000, this._cancellable, () => {});
    }

    // The player's app: its DesktopEntry, else the app owning its process.
    _app() {
        const system = Shell.AppSystem.get_default();
        const byEntry = this.desktopEntry ? system.lookup_app(`${this.desktopEntry}.desktop`) : null;
        if (byEntry)
            return byEntry;
        return this.pid ? Shell.WindowTracker.get_default().get_app_from_pid(this.pid) : null;
    }

    call(method) {
        Gio.DBus.session.call(this.busName, MPRIS_PATH, PLAYER_IFACE, method, null, null,
            Gio.DBusCallFlags.NONE, 3000, this._cancellable, (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch {}
            });
    }

    destroy() {
        this._cancellable.cancel();
        Gio.DBus.session.signal_unsubscribe(this._signalId);
    }
}

const NowPlayingButton = GObject.registerClass({
    GTypeName: 'BananaStatusWidgetsNowPlayingButton',
}, class NowPlayingButton extends PanelMenu.Button {
    _init() {
        super._init(0.5, _('Now Playing'), false);
        this.add_style_class_name(`${CSS_PREFIX}-now-playing`);
        const box = new St.BoxLayout({style_class: 'panel-status-indicators-box'});
        box.add_child(new St.Icon({icon_name: 'audio-x-generic-symbolic', style_class: 'system-status-icon'}));
        this.label = new St.Label({y_align: Clutter.ActorAlign.CENTER, style_class: `${CSS_PREFIX}-now-playing-title`});
        box.add_child(this.label);
        this.add_child(box);
    }
});

export class NowPlayingWidget extends Widget {
    enable() {
        this._players = new Map();
        this._button = new NowPlayingButton();
        // The panel may destroy it first (session mode changes): forget it then.
        this._button.connect('destroy', () => {
            this._button = null;
        });
        this._button.hide();
        addTooltip(this._button, () => {
            const p = this._current();
            return p ? [p.title, p.artist].filter(Boolean).join(' — ') : '';
        });
        addToPanel('now-playing', this._button);

        this._nameId = Gio.DBus.session.signal_subscribe('org.freedesktop.DBus',
            'org.freedesktop.DBus', 'NameOwnerChanged', '/org/freedesktop/DBus', null,
            Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _sig, params) => {
                const [name, , owner] = params.deepUnpack();
                if (!name.startsWith(MPRIS_PREFIX))
                    return;
                if (owner)
                    this._add(name);
                else
                    this._remove(name);
            });
        Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'ListNames', null, new GLib.VariantType('(as)'), Gio.DBusCallFlags.NONE, 3000, null,
            (conn, res) => {
                try {
                    const [names] = conn.call_finish(res).deepUnpack();
                    names.filter(n => n.startsWith(MPRIS_PREFIX)).forEach(n => this._add(n));
                } catch {}
            });
    }

    disable() {
        super.disable();
        if (this._nameId)
            Gio.DBus.session.signal_unsubscribe(this._nameId);
        this._nameId = 0;
        for (const p of this._players?.values() ?? [])
            p.destroy();
        this._players = null;
        this._button?.destroy();
        this._button = null;
    }

    _add(name) {
        if (!this._players || this._players.has(name))
            return;
        this._players.set(name, new Player(name, () => this._sync()));
    }

    _remove(name) {
        this._players?.get(name)?.destroy();
        this._players?.delete(name);
        this._sync();
    }

    // The player shown: one that is playing, else one that is paused.
    _current() {
        const all = [...(this._players?.values() ?? [])].filter(p => p.title);
        return all.find(p => p.status === 'Playing') ?? all.find(p => p.status === 'Paused') ?? null;
    }

    _sync() {
        if (!this._button)
            return;
        const player = this._current();
        this._button.visible = !!player;
        this._button.label.text = player ? truncate(player.title, MAX_TITLE_CHARS) : '';
        // Kept filled: GNOME refuses to open an empty menu.
        this._fillMenu();
    }

    _fillMenu() {
        const menu = this._button.menu;
        menu.removeAll();
        const player = this._current();
        if (!player)
            return;
        // One block with the art, title and artist; it opens the player.
        const track = new PopupMenu.PopupBaseMenuItem({style_class: `${CSS_PREFIX}-now-playing-info`});
        // A CSS background, not an St.Icon: St clips it to the rounded corners.
        if (player.artUrl) {
            track.add_child(new St.Widget({
                y_align: Clutter.ActorAlign.CENTER,
                style_class: `${CSS_PREFIX}-now-playing-art`,
                style: `background-image: url("${player.artUrl.replaceAll('"', '%22')}");`,
            }));
        }
        const text = new St.BoxLayout({vertical: true, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        text.add_child(new St.Label({text: player.title, style_class: `${CSS_PREFIX}-now-playing-track`}));
        if (player.artist)
            text.add_child(new St.Label({text: player.artist, style_class: `${CSS_PREFIX}-now-playing-artist`}));
        track.add_child(text);
        track.label_actor = text.get_first_child();
        track.connect('activate', () => player.raise());
        menu.addMenuItem(track);

        const controls = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const row = new St.BoxLayout({x_expand: true, x_align: Clutter.ActorAlign.CENTER,
            style_class: `${CSS_PREFIX}-now-playing-controls`});
        const button = (icon, method, label) => {
            const b = new St.Button({
                style_class: 'icon-button', can_focus: true, accessible_name: label,
                child: new St.Icon({icon_name: icon, style_class: 'popup-menu-icon'}),
            });
            b.connect('clicked', () => player.call(method));
            row.add_child(b);
        };
        button('media-skip-backward-symbolic', 'Previous', _('Previous'));
        button(player.status === 'Playing' ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic',
            'PlayPause', _('Play or Pause'));
        button('media-skip-forward-symbolic', 'Next', _('Next'));
        controls.add_child(row);
        menu.addMenuItem(controls);
    }
}
