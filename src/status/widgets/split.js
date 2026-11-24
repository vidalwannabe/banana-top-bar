// Separate battery, Wi-Fi, sound and Bluetooth icons, each with its own menu.
// GNOME's own indicators move into our buttons (so they keep updating) and back
// on disable; the menus reuse GNOME's toggles and mixer.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import {getMixerControl} from 'resource:///org/gnome/shell/ui/status/volume.js';
import {InjectionManager, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {CSS_PREFIX, StockStash, Widget, addToPanel, openSettingsPanel} from './util.js';
import {addTooltip} from '../../shared/tooltip.js';

const findToggle = (indicator, className) =>
    (indicator?.quickSettingsItems ?? []).find(t => t?.constructor?.name === className) ?? null;

// `indicator(qs)`: GNOME's indicator actor; `toggle(qs)`: the toggle the menu mirrors.
// `stateIcon(toggle)`: the icon shown while GNOME's indicator shows none (GNOME hides
// Wi-Fi when disconnected and Bluetooth when no device is connected), as long as the
// computer has the hardware: `present(toggle)` says so (null: unknown yet), and
// `presenceSource(toggle)` emits `presenceSignals` when that may change.
const SPECS = [
    {
        name: 'wifi', title: () => _('Wi-Fi'),
        indicator: qs => qs._network,
        toggle: qs => findToggle(qs._network, 'NMWirelessToggle'),
        // GNOME hides the toggle when networking is off; its icon then is stale.
        stateIcon: toggle => (toggle?.visible && toggle.icon_name) || 'network-wireless-offline-symbolic',
        // A Wi-Fi card NetworkManager knows (on, off or blocked). GNOME's client
        // arrives a moment after the indicator.
        present: toggle => {
            const client = toggle?._client;
            if (typeof client?.get_devices !== 'function')
                return null;
            if (!client.nm_running)
                return false;
            const wifi = toggle._deviceType ?? 2; // NM.DeviceType.WIFI
            return client.get_devices().some(d => d.get_device_type() === wifi);
        },
        presenceSource: toggle => toggle?._client ?? null,
        presenceSignals: ['device-added', 'device-removed', 'notify::nm-running'],
        panel: 'gnome-wifi-panel.desktop', settingsLabel: () => _('Wi-Fi Settings…'),
    },
    {
        name: 'bluetooth', title: () => _('Bluetooth'),
        indicator: qs => qs._bluetooth,
        toggle: qs => findToggle(qs._bluetooth, 'BluetoothToggle'),
        stateIcon: toggle => toggle?.icon_name || 'bluetooth-disabled-symbolic',
        // A Bluetooth adapter (on, off or blocked): GnomeBluetooth.AdapterState.ABSENT is 0.
        present: toggle => {
            const client = toggle?._client;
            if (!client || !('adapter_state' in client))
                return null;
            return client.adapter_state !== 0;
        },
        presenceSource: toggle => toggle?._client ?? null,
        presenceSignals: ['notify::adapter-state', 'notify::active'],
        panel: 'gnome-bluetooth-panel.desktop', settingsLabel: () => _('Bluetooth Settings…'),
    },
    {
        name: 'sound', title: () => _('Sound'),
        indicator: qs => qs._volumeOutput,
        volume: true,
        panel: 'gnome-sound-panel.desktop', settingsLabel: () => _('Sound Settings…'),
    },
    {
        name: 'battery', title: () => _('Battery'),
        indicator: qs => qs._system,
        // GNOME 48 keeps the battery toggle inside the system item.
        toggle: qs => qs._system?._systemItem?.powerToggle ?? null,
        powerMode: qs => findToggle(qs._powerProfiles, 'PowerProfilesToggle'),
        percentage: true,
        panel: 'gnome-power-panel.desktop', settingsLabel: () => _('Battery Settings…'),
    },
];

const SplitButton = GObject.registerClass({
    GTypeName: 'BananaStatusWidgetsSplitButton',
}, class SplitButton extends PanelMenu.Button {
    _init(spec) {
        super._init(0.5, spec.title(), false);
        addTooltip(this, () => spec.title());
        this.add_style_class_name(`${CSS_PREFIX}-split`);
        this.add_style_class_name(`${CSS_PREFIX}-icon-button`);
        this.add_style_class_name(`${CSS_PREFIX}-${spec.name}`);
        this.box = new St.BoxLayout({style_class: 'panel-status-indicators-box'});
        this.add_child(this.box);
        this.menu.actor.add_style_class_name(`${CSS_PREFIX}-split-menu`);
    }
});

// One split icon: owns the button, the stashed stock indicator and the menu.
class SplitIcon {
    constructor(widget, spec, qs) {
        this._widget = widget;
        this._spec = spec;
        this._qs = qs;
        this._stash = new StockStash();
        this._ids = [];
        this._indicator = spec.indicator(qs);
        this.button = new SplitButton(spec);

        this._stash.detach(this._indicator);
        try {
            this._build();
        } catch (e) {
            // Never leave GNOME's indicator stranded in a half-built button.
            this.destroy();
            throw e;
        }
    }

    _build() {
        const spec = this._spec;
        this.button.box.add_child(this._indicator);
        this._watch(this._indicator, 'notify::visible', () => this._syncVisible());
        if (spec.stateIcon) {
            // Our own icon next to GNOME's, for when GNOME's shows nothing.
            this._stateIcon = new St.Icon({style_class: 'system-status-icon'});
            this.button.box.add_child(this._stateIcon);
            for (const child of this._indicator.get_children())
                this._watch(child, 'notify::visible', () => this._syncVisible());
            this._toggle = spec.toggle?.(this._qs) ?? null;
            if (this._toggle) {
                this._watch(this._toggle, 'notify::icon-name', () => this._syncVisible());
                this._watch(this._toggle, 'notify::visible', () => this._syncVisible());
            }
            this._connectPresence();
        }
        this._syncVisible();

        this.button.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._fillMenu();
        });
        this._fillMenu();
        addToPanel(spec.name, this.button);
    }

    _watch(object, signal, callback) {
        this._ids.push([object, object.connect(signal, callback)]);
    }

    _syncVisible() {
        if (!this._stateIcon) {
            // Shown only while GNOME shows the indicator.
            this.button.visible = this._indicator.visible;
            return;
        }
        // GNOME's icons when it shows any, else ours when the hardware is there,
        // else nothing. GNOME can leave its indicator visible with every icon
        // hidden (an empty button).
        const stock = this._indicator.visible &&
            this._indicator.get_children().some(c => c.visible);
        // Unknown: hidden while GNOME's client is still on its way; after that
        // (GNOME's internals changed), GNOME shows the toggle only with hardware.
        const present = this._spec.present(this._toggle) ??
            (this._presenceRetry ? false : !!this._toggle?.visible);
        this._stateIcon.icon_name = this._spec.stateIcon(this._toggle);
        this._stateIcon.visible = !stock && present;
        this.button.visible = stock || present;
    }

    // Follows the hardware coming and going (a USB adapter, NetworkManager
    // restarting). GNOME's network client arrives after the indicator: look again
    // each second for a minute.
    _connectPresence() {
        const source = this._spec.presenceSource(this._toggle);
        if (source && typeof source.connectObject === 'function') {
            const sync = () => this._syncVisible();
            source.connectObject(...this._spec.presenceSignals.flatMap(s => [s, sync]), this.button);
            this._presenceSource = source;
            return;
        }
        let tries = 0;
        this._presenceRetry = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            if (!this.button || this._presenceSource)
                return GLib.SOURCE_REMOVE;
            const later = this._spec.presenceSource(this._toggle);
            if (!later && ++tries < 60)
                return GLib.SOURCE_CONTINUE;
            this._presenceRetry = 0;
            if (later) {
                this._connectPresence();
                this._syncVisible();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    refreshVisible() {
        this._syncVisible();
    }


    _fillMenu() {
        const menu = this.button.menu;
        menu.removeAll();
        const spec = this._spec;
        const toggle = spec.toggle?.(this._qs) ?? null;

        const header = new PopupMenu.PopupMenuItem(spec.title(), {reactive: false, can_focus: false});
        header.label.add_style_class_name(`${CSS_PREFIX}-split-title`);
        menu.addMenuItem(header);

        if (toggle) {
            const status = toggle.subtitle || (spec.percentage ? toggle.title : '');
            if (status) {
                const info = new PopupMenu.PopupMenuItem(status, {reactive: false, can_focus: false});
                info.label.add_style_class_name(`${CSS_PREFIX}-split-status`);
                menu.addMenuItem(info);
            }
            if (!spec.percentage) {
                const sw = new PopupMenu.PopupSwitchMenuItem(_('On'), toggle.checked);
                sw.connect('toggled', (_i, state) => {
                    // St.Button's clicked carries the mouse button; without it
                    // GJS throws and the toggle never changes.
                    if (state !== toggle.checked)
                        toggle.emit('clicked', Clutter.BUTTON_PRIMARY);
                });
                menu.addMenuItem(sw);
            }
        }

        // Wi-Fi networks and Bluetooth devices: listed right here (falls back to
        // opening GNOME's own list in Quick Settings if GNOME's internals change).
        const listed = toggle &&
            ((spec.name === 'wifi' && this._addNetworks(menu, toggle)) ||
             (spec.name === 'bluetooth' && this._addDevices(menu, toggle)));
        if (!listed && toggle?.menu && !spec.percentage) {
            const more = new PopupMenu.PopupMenuItem(spec.name === 'wifi' ? _('Networks…') : _('Devices…'));
            more.connect('activate', () => this._openToggleMenu(toggle));
            menu.addMenuItem(more);
        }

        if (spec.volume) {
            menu.addMenuItem(this._volumeItem());
            this._addOutputs(menu);
        }

        const mode = spec.powerMode?.(this._qs);
        if (mode?.visible)
            this._addPowerModes(menu, mode);

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const settings = new PopupMenu.PopupMenuItem(spec.settingsLabel());
        settings.connect('activate', () => openSettingsPanel(spec.panel));
        menu.addMenuItem(settings);
    }

    // GNOME's Wi-Fi device items (NMWirelessDeviceItem), or null when the
    // internals we rely on are missing.
    _wifiDevices(toggle) {
        const items = toggle._items;
        if (!(items instanceof Map))
            return null;
        const devices = [...items.values()];
        return devices.every(d => d?._itemSorter && d._networkItems instanceof Map) ? devices : null;
    }

    // The networks GNOME's Wi-Fi toggle knows, in its order; picking one connects.
    // Returns false when it can't, so the caller offers Quick Settings instead.
    _addNetworks(menu, toggle) {
        const devices = this._wifiDevices(toggle);
        if (!devices)
            return false;
        // Wi-Fi off or a hotspot running: nothing to pick.
        if (!toggle.checked || !toggle.menu_enabled || devices.length === 0)
            return true;

        const section = new PopupMenu.PopupMenuSection();
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(_('Networks')));
        menu.addMenuItem(section);

        const fill = () => {
            section.removeAll();
            let count = 0;
            for (const device of devices) {
                if (devices.length > 1)
                    section.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(device._deviceName || ''));
                for (const gnomeItem of device._itemSorter) {
                    // GNOME hides some (over its limit, or unusable on the lock screen).
                    if (!gnomeItem.visible || !gnomeItem.network)
                        continue;
                    section.addMenuItem(this._networkItem(gnomeItem.network));
                    count++;
                }
            }
            if (count === 0) {
                section.addMenuItem(new PopupMenu.PopupMenuItem(_('Searching for networks…'),
                    {reactive: false, can_focus: false}));
            }
        };
        fill();
        // Built at startup too, with the menu closed: scan only once it opens.
        if (this.button.menu.isOpen)
            this._followNetworks(section, devices, toggle, fill);
        return true;
    }

    // While the menu is open: rescan every 15 s, as GNOME does while its own list
    // is open, and rebuild the list as networks come and go.
    _followNetworks(section, devices, toggle, fill) {
        let pending = 0;
        const refill = () => {
            if (pending)
                return;
            pending = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                pending = 0;
                if (this.button?.menu.isOpen)
                    fill();
                return GLib.SOURCE_REMOVE;
            });
        };
        // NM.Device has its own disconnect() (drops the network connection), so
        // signals go through connectObject/disconnectObject.
        const watched = devices.map(d => d._device).filter(Boolean);
        for (const nm of watched) {
            nm.connectObject(
                'access-point-added', refill,
                'access-point-removed', refill,
                'notify::active-access-point', refill,
                'notify::active-connection', refill,
                section);
        }

        const scan = () => toggle._scanDevices?.().catch(e => this._widget.log.error(e));
        scan();
        let scanId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 15, () => {
            scan();
            return GLib.SOURCE_CONTINUE;
        });

        let stopped = false;
        const stop = () => {
            if (stopped)
                return;
            stopped = true;
            for (const nm of watched)
                nm.disconnectObject(section);
            this.button?.menu.disconnect(closeId);
            GLib.source_remove(scanId);
            if (pending)
                GLib.source_remove(pending);
            scanId = pending = 0;
            if (this._stopNetworks === stop)
                this._stopNetworks = null;
        };
        const closeId = this.button.menu.connect('open-state-changed', (_m, open) => {
            if (!open)
                stop();
        });
        section.connect('destroy', stop);
        this._stopNetworks = stop;
    }

    // One network: signal icon, name, lock when secure, check when connected.
    _networkItem(network) {
        const item = new PopupMenu.PopupBaseMenuItem({style_class: 'nm-network-item'});
        item.add_child(new St.Icon({
            icon_name: network.icon_name || 'network-wireless-signal-none-symbolic',
            style_class: 'popup-menu-icon',
        }));
        item.add_child(new St.Label({
            text: network.name,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        if (network.secure) {
            item.add_child(new St.Icon({
                icon_name: 'network-wireless-encrypted-symbolic',
                style_class: 'popup-menu-icon',
            }));
        }
        item.setOrnament(network.is_active ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
        item.connect('activate', () => {
            if (!network.is_active)
                network.activate();
        });
        return item;
    }

    // GNOME's Bluetooth client (BtClient), or null when the internals we rely on
    // are missing.
    _btClient(toggle) {
        const client = toggle._client;
        return typeof client?.getDevices === 'function' &&
            typeof client.toggleDevice === 'function' &&
            typeof client.connectObject === 'function' ? client : null;
    }

    // The paired devices GNOME's Bluetooth toggle lists, connected first; picking
    // one connects it, or disconnects it when connected. Returns false when it
    // can't, so the caller offers Quick Settings instead.
    _addDevices(menu, toggle) {
        const client = this._btClient(toggle);
        if (!client)
            return false;
        // Device path -> true while connecting, false while disconnecting.
        this._btPending ??= new Map();

        // Filled again when Bluetooth goes on or off with the menu open.
        const section = new PopupMenu.PopupMenuSection();
        menu.addMenuItem(section);
        const fill = () => {
            section.removeAll();
            // Off: nothing to pick (GNOME lists nothing either).
            if (!client.active)
                return;
            section.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(_('Devices')));
            const devices = [...client.getDevices()]
                .filter(d => d.connectable)
                .sort((a, b) => (b.connected - a.connected) ||
                    (a.alias ?? '').localeCompare(b.alias ?? ''));
            for (const device of devices)
                section.addMenuItem(this._deviceItem(client, device));
            if (devices.length === 0) {
                section.addMenuItem(new PopupMenu.PopupMenuItem(_('No paired devices'),
                    {reactive: false, can_focus: false}));
            }
        };
        fill();
        // Built at startup too, with the menu closed: follow changes only once it opens.
        if (this.button.menu.isOpen)
            this._followDevices(section, client, fill);
        return true;
    }

    // While the menu is open: rebuild the list as devices come, go, connect and
    // disconnect, and when Bluetooth goes on or off.
    _followDevices(section, client, fill) {
        let pending = 0;
        const refill = () => {
            if (pending)
                return;
            pending = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                pending = 0;
                if (this.button?.menu.isOpen)
                    fill();
                return GLib.SOURCE_REMOVE;
            });
        };
        client.connectObject(
            'devices-changed', refill,
            'notify::active', refill,
            section);
        this._refillDevices = refill;

        let stopped = false;
        const stop = () => {
            if (stopped)
                return;
            stopped = true;
            client.disconnectObject(section);
            this.button?.menu.disconnect(closeId);
            if (pending)
                GLib.source_remove(pending);
            pending = 0;
            if (this._refillDevices === refill)
                this._refillDevices = null;
            if (this._stopDevices === stop)
                this._stopDevices = null;
        };
        const closeId = this.button.menu.connect('open-state-changed', (_m, open) => {
            if (!open)
                stop();
        });
        section.connect('destroy', stop);
        this._stopDevices = stop;
    }

    // One device: its icon, name, a check when connected, and what it is doing.
    _deviceItem(client, device) {
        const path = device.get_object_path();
        const item = new PopupMenu.PopupBaseMenuItem({style_class: 'bt-device-item'});
        item.add_child(new St.Icon({
            icon_name: device.icon || 'bluetooth-active-symbolic',
            style_class: 'popup-menu-icon',
        }));
        item.add_child(new St.Label({
            text: device.alias || device.name || '',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const busy = this._btPending.get(path);
        if (busy !== undefined) {
            item.add_child(new St.Label({
                text: busy ? _('Connecting…') : _('Disconnecting…'),
                style_class: 'device-subtitle', // GNOME's dimmed text
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        item.setOrnament(device.connected ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
        item.connect('activate', () => {
            if (!this._btPending || this._btPending.has(path))
                return;
            this._btPending.set(path, !device.connected);
            this._refillDevices?.();
            // toggleDevice logs its own errors.
            client.toggleDevice(device).catch(e => this._widget.log.error(e)).finally(() => {
                this._btPending?.delete(path);
                this._refillDevices?.();
            });
        });
        return item;
    }

    _openToggleMenu(toggle) {
        const qs = Main.panel.statusArea.quickSettings;
        this.button.menu.close();
        qs.menu.open();
        this._widget.idle(() => {
            if (qs.menu.isOpen)
                toggle.menu.open(true);
        });
    }

    // The power modes, from GNOME's power mode toggle (its D-Bus proxy).
    _addPowerModes(menu, modeToggle) {
        const proxy = modeToggle._proxy;
        const profiles = (proxy?.Profiles ?? [])
            .map(p => p.Profile?.unpack?.() ?? p.Profile)
            .filter(Boolean);
        const names = {
            'performance': _('Performance'),
            'balanced': _('Balanced'),
            'power-saver': _('Power Saver'),
        };
        if (profiles.length < 2) {
            menu.addMenuItem(new PopupMenu.PopupMenuItem(`${_('Power Mode')}: ${modeToggle.subtitle || modeToggle.title}`,
                {reactive: false, can_focus: false}));
            return;
        }
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(_('Power Mode')));
        const order = ['performance', 'balanced', 'power-saver'];
        profiles.sort((a, b) => order.indexOf(a) - order.indexOf(b));
        for (const profile of profiles) {
            const item = new PopupMenu.PopupMenuItem(names[profile] ?? profile);
            item.setOrnament(proxy.ActiveProfile === profile ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NO_DOT);
            item.connect('activate', () => {
                proxy.ActiveProfile = profile;
            });
            menu.addMenuItem(item);
        }
    }

    // Audio outputs, default marked; picking one makes it the default.
    _addOutputs(menu) {
        const mixer = getMixerControl();
        const sinks = mixer.get_sinks?.() ?? [];
        if (sinks.length < 2)
            return;
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(_('Output')));
        const current = mixer.get_default_sink();
        for (const sink of sinks) {
            const item = new PopupMenu.PopupMenuItem(sink.get_description() || sink.get_name());
            item.setOrnament(sink === current ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NO_DOT);
            item.connect('activate', () => mixer.set_default_sink(sink));
            menu.addMenuItem(item);
        }
    }

    // Output volume slider bound to the default sink.
    _volumeItem() {
        const item = new PopupMenu.PopupBaseMenuItem({activate: false});
        const icon = new St.Icon({icon_name: 'audio-volume-high-symbolic', style_class: 'popup-menu-icon'});
        const slider = new Slider(0);
        slider.x_expand = true;
        item.add_child(icon);
        item.add_child(slider);
        const mixer = getMixerControl();
        let sink = null;
        let sinkId = 0;
        let changing = false;
        const sync = () => {
            if (!sink || changing)
                return;
            const max = mixer.get_vol_max_norm();
            // Suppress our write-back: it would echo outside changes and zero a muted sink.
            changing = true;
            slider.value = sink.is_muted ? 0 : sink.volume / max;
            changing = false;
        };
        let muteId = 0;
        const setSink = () => {
            if (sink && sinkId) {
                sink.disconnect(sinkId);
                sink.disconnect(muteId);
            }
            sink = mixer.get_default_sink();
            sinkId = sink ? sink.connect('notify::volume', sync) : 0;
            muteId = sink ? sink.connect('notify::is-muted', sync) : 0;
            item.visible = !!sink;
            sync();
        };
        const mixerId = mixer.connect('default-sink-changed', setSink);
        slider.connect('notify::value', () => {
            if (!sink || changing)
                return;
            changing = true;
            const max = mixer.get_vol_max_norm();
            sink.volume = Math.round(slider.value * max);
            if (sink.is_muted && slider.value > 0)
                sink.change_is_muted(false);
            sink.push_volume();
            changing = false;
        });
        item.connect('destroy', () => {
            mixer.disconnect(mixerId);
            if (sink && sinkId) {
                sink.disconnect(sinkId);
                sink.disconnect(muteId);
            }
        });
        setSink();
        return item;
    }

    destroy() {
        if (!this.button)
            return;
        this._stopNetworks?.();
        this._stopDevices?.();
        this._btPending = null;
        if (this._presenceRetry)
            GLib.source_remove(this._presenceRetry);
        this._presenceRetry = 0;
        this._presenceSource?.disconnectObject(this.button);
        this._presenceSource = null;
        for (const [object, id] of this._ids) {
            try {
                object.disconnect(id);
            } catch {}
        }
        this._ids = [];
        // Back to Quick Settings before the button goes.
        if (this._indicator.get_parent() === this.button.box)
            this.button.box.remove_child(this._indicator);
        this._stash.restoreAll();
        this.button.destroy();
        this.button = null;
    }
}

// Any other Quick Settings icon (night light, camera, GSConnect...): a button that
// opens Quick Settings.
const OtherButton = GObject.registerClass({
    GTypeName: 'BananaStatusWidgetsOtherSplitButton',
}, class OtherButton extends PanelMenu.Button {
    _init() {
        super._init(0.5, _('Quick Settings'), true);
        this.add_style_class_name(`${CSS_PREFIX}-split`);
        this.box = new St.BoxLayout({style_class: 'panel-status-indicators-box'});
        this.add_child(this.box);
    }

    vfunc_event(event) {
        const type = event.type();
        if (type === Clutter.EventType.BUTTON_RELEASE || type === Clutter.EventType.TOUCH_END) {
            Main.panel.statusArea.quickSettings?.menu.toggle();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }
});

class OtherIcon {
    constructor(actor) {
        this._actor = actor;
        this._stash = new StockStash();
        this.button = new OtherButton();
        this.button._bananaSource = actor; // names.js: the program behind it
        // The Shell may destroy the bar (on shutdown) before we do.
        this.button.connect('destroy', () => {
            this.button = null;
        });
        this._stash.detach(actor);
        this.button.box.add_child(actor);
        this._visibleId = actor.connect('notify::visible', () => this._syncVisible());
        this._destroyId = actor.connect('destroy', () => {
            // Its owner (another extension) went away: drop the button.
            this._actor = null;
            this.onGone?.();
        });
        this._syncVisible();
        // Stable name for saved lists: the Quick Settings field (_nightLight -> qs-nightlight),
        // else the class (most stock ones are "Indicator").
        const qs = Main.panel.statusArea.quickSettings;
        const field = Object.keys(qs ?? {}).find(k => k.startsWith('_') && qs[k] === actor);
        const label = field ? field.slice(1) : (actor.constructor?.name || 'icon');
        const base = `qs-${label.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}`;
        let name = base;
        for (let n = 2; Main.panel.statusArea[`banana-${name}`]; n++)
            name = `${base}-${n}`;
        addToPanel(name, this.button);
    }

    _syncVisible() {
        if (this._actor && this.button)
            this.button.visible = this._actor.visible;
    }

    destroy() {
        if (!this.button)
            return;
        if (this._actor) {
            this._actor.disconnect(this._visibleId);
            this._actor.disconnect(this._destroyId);
            if (this._actor.get_parent() === this.button.box)
                this.button.box.remove_child(this._actor);
            this._stash.restoreAll();
        }
        this.button?.destroy();
        this.button = null;
    }
}

export class SplitIndicatorsWidget extends Widget {
    enable() {
        // Even spacing on the right while icons are separate (stylesheet.d/status-widgets.css).
        Main.panel.add_style_class_name(`${CSS_PREFIX}-split-icons`);
        this._icons = new Map();
        this._others = new Map(); // stock or foreign indicator -> OtherIcon
        this._gone = new Set(); // buttons whose icon was destroyed, to drop
        this._ready = false;
        // The percentage is GNOME's label in the battery icon; our setting mirrors Settings › Power.
        this._interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this.onSetting('show-battery-percentage', () => this._syncPercentage(true));
        this.connections.connect(this._interface, 'changed::show-battery-percentage',
            () => this._syncPercentage(false));
        // Start from what GNOME shows now.
        this._syncPercentage(false);
        this.whenQuickSettingsReady(qs => {
            this._qs = qs;
            this._ready = true;
            // Without its icons Quick Settings would be empty: give it an icon, like Control Center.
            this._ccIcon = new St.Icon({
                icon_name: 'preferences-system-symbolic',
                style_class: `system-status-icon ${CSS_PREFIX}-control-center-icon`,
            });
            qs._indicators.add_child(this._ccIcon);
            // GNOME inserts other extensions' icons next to its brightness icon, which fails
            // once that is split out (GSConnect lost its icon): insert at the start.
            this._injections = new InjectionManager();
            this._injections.overrideMethod(qs, 'addExternalIndicator', original => function (...args) {
                const brightness = this._brightness;
                if (brightness && brightness.get_parent() !== this._indicators) {
                    this._brightness = null;
                    try {
                        return original.apply(this, args);
                    } finally {
                        this._brightness = brightness;
                    }
                }
                return original.apply(this, args);
            });
            // Icons can join the group later (another extension enabled).
            this.connections.connect(qs._indicators, 'child-added', () => this.idle(() => this._sync()));
            this._sync();
            // Extensions that connect to a service first (GSConnect) add icons seconds later.
            for (const ms of [3000, 10000])
                this.timeout(ms, () => {
                    this._sync();
                    return GLib.SOURCE_REMOVE;
                });
        });
    }

    disable() {
        super.disable();
        Main.panel.remove_style_class_name(`${CSS_PREFIX}-split-icons`);
        for (const icon of [...(this._icons?.values() ?? [])].reverse()) {
            try {
                icon.destroy();
            } catch (e) {
                this.log.error('restoring a split icon failed:', e);
            }
        }
        this._icons = null;
        for (const other of [...(this._others?.values() ?? [])].reverse()) {
            try {
                other.destroy();
            } catch (e) {
                this.log.error('restoring a Quick Settings icon failed:', e);
            }
        }
        this._others = null;
        for (const other of this._gone ?? [])
            other.destroy();
        this._gone = null;
        this._injections?.clear();
        this._injections = null;
        this._ccIcon?.destroy();
        this._ccIcon = null;
        this._qs = null;
    }

    _syncPercentage(fromUs) {
        if (!this.settings.settings_schema.has_key('show-battery-percentage'))
            return;
        const ours = this.settings.get_boolean('show-battery-percentage');
        const gnome = this._interface.get_boolean('show-battery-percentage');
        if (ours === gnome)
            return;
        if (fromUs)
            this._interface.set_boolean('show-battery-percentage', ours);
        else
            this.settings.set_boolean('show-battery-percentage', gnome);
    }

    _sync() {
        if (!this._ready)
            return;
        for (const spec of SPECS) {
            const want = !!spec.indicator(this._qs);
            const have = this._icons.get(spec.name);
            have?.refreshVisible();
            if (want && !have) {
                try {
                    this._icons.set(spec.name, new SplitIcon(this, spec, this._qs));
                } catch (e) {
                    this.log.error(`splitting the ${spec.name} icon failed:`, e);
                }
            } else if (!want && have) {
                have.destroy();
                this._icons.delete(spec.name);
            }
        }

        // Everything still in the group, except Quick Settings' own icon.
        for (const actor of [...this._qs._indicators.get_children()]) {
            if (actor === this._ccIcon || this._others.has(actor))
                continue;
            try {
                const other = new OtherIcon(actor);
                // Destroying our button while its icon is being destroyed crashes GNOME Shell: wait.
                other.onGone = () => {
                    this._others?.delete(actor);
                    this._gone.add(other);
                    this.idle(() => {
                        this._gone?.delete(other);
                        other.destroy();
                    });
                };
                this._others.set(actor, other);
            } catch (e) {
                this.log.error('splitting a Quick Settings icon failed:', e);
            }
        }
    }
}
