// Separate battery, Wi-Fi, sound and Bluetooth icons (split-system-indicators),
// each with a short menu of its own, like the macOS menu bar.
//
// The icon is GNOME's own indicator, taken out of the Quick Settings icon
// group and put in our button, so GNOME keeps updating it (signal strength,
// charge, mute). It goes back to Quick Settings on disable or when its show-*
// key turns off. The menu reuses GNOME's own toggles (Wi-Fi, Bluetooth) and
// the mixer (volume), and ends with a shortcut to the matching Settings panel.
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
import {CSS_PREFIX, StockStash, Widget, addToPanel, getBoolean, openSettingsPanel} from './util.js';
import {addTooltip} from '../../shared/tooltip.js';

const findToggle = (indicator, className) =>
    (indicator?.quickSettingsItems ?? []).find(t => t?.constructor?.name === className) ?? null;

// What each split icon is made of. `indicator(qs)` is GNOME's indicator
// actor; `toggle(qs)` the Quick Settings toggle the menu switch mirrors.
const SPECS = [
    {
        name: 'wifi', key: 'show-wifi', title: () => _('Wi-Fi'),
        indicator: qs => qs._network,
        toggle: qs => findToggle(qs._network, 'NMWirelessToggle'),
        panel: 'gnome-wifi-panel.desktop', settingsLabel: () => _('Wi-Fi Settings…'),
    },
    {
        name: 'bluetooth', key: 'show-bluetooth', title: () => _('Bluetooth'),
        indicator: qs => qs._bluetooth,
        toggle: qs => findToggle(qs._bluetooth, 'BluetoothToggle'),
        panel: 'gnome-bluetooth-panel.desktop', settingsLabel: () => _('Bluetooth Settings…'),
    },
    {
        name: 'sound', key: 'show-sound', title: () => _('Sound'),
        indicator: qs => qs._volumeOutput,
        volume: true,
        panel: 'gnome-sound-panel.desktop', settingsLabel: () => _('Sound Settings…'),
    },
    {
        name: 'battery', key: 'show-battery', title: () => _('Battery'),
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
        // The button shows only while GNOME shows the indicator (no Wi-Fi
        // device, no battery, Bluetooth off...) and the user wants it.
        this._watch(this._indicator, 'notify::visible', () => this._syncVisible());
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
        const wanted = getBoolean(this._widget.settings, this._spec.key, true);
        this.button.visible = wanted && this._indicator.visible;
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
                    if (state !== toggle.checked)
                        toggle.emit('clicked');
                });
                menu.addMenuItem(sw);
            }
        }

        // Wi-Fi networks and Bluetooth devices: GNOME's own list, in Quick
        // Settings, opened at that toggle's menu.
        if (toggle?.menu && !spec.percentage) {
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

    // The audio outputs, the default one marked; picking one makes it the
    // default.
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
            // Our own write-back must not fire: it would echo outside changes
            // and set a muted sink to 0.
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

// Any other icon in the Quick Settings group (night light, camera,
// microphone, location, and icons other extensions add there, such as
// GSConnect): its own button that opens Quick Settings when clicked.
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
        // A stable name (saved order and hidden lists refer to it): the Quick
        // Settings field holding it (_nightLight -> qs-nightlight), else its
        // class; most stock classes are all named "Indicator".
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
        // Strict, even spacing on the right while icons are separate (see
        // stylesheet.d/status-widgets.css).
        Main.panel.add_style_class_name(`${CSS_PREFIX}-split-icons`);
        this._icons = new Map();
        this._others = new Map(); // stock or foreign indicator -> OtherIcon
        this._gone = new Set(); // buttons whose icon was destroyed, to drop
        this._ready = false;
        for (const spec of SPECS)
            this.onSetting(spec.key, () => this._sync());
        // The battery percentage is GNOME's own label inside the battery
        // icon; our setting and GNOME's (Settings › Power) stay the same.
        this._interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this.onSetting('show-battery-percentage', () => this._syncPercentage(true));
        this.connections.connect(this._interface, 'changed::show-battery-percentage',
            () => this._syncPercentage(false));
        // Start from what GNOME shows now.
        this._syncPercentage(false);
        this.whenQuickSettingsReady(qs => {
            this._qs = qs;
            this._ready = true;
            // With its icons moved out, Quick Settings would be an empty
            // button; give it an icon of its own, like Control Center.
            this._ccIcon = new St.Icon({
                icon_name: 'preferences-system-symbolic',
                style_class: `system-status-icon ${CSS_PREFIX}-control-center-icon`,
            });
            qs._indicators.add_child(this._ccIcon);
            // GNOME inserts icons from other extensions next to its
            // brightness icon; once that one is split out the insert fails
            // and the icon is lost (GSConnect). Insert at the start instead.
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
            // Extensions that connect to a service first (GSConnect) add their
            // icon seconds later; look again then, in case it slipped by.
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
            // A show-* key off hides the icon (it does not go back to Quick
            // Settings): the icon exists whenever its indicator does.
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
                // Destroying our button while the icon inside it is being
                // destroyed crashes GNOME Shell: drop it once that finished.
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
