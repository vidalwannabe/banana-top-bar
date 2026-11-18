import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {CSS_PREFIX, Widget, getBoolean, getString} from './util.js';

const DESKTOP_KEYS = ['clock-format', 'clock-show-seconds', 'clock-show-weekday', 'clock-show-date'];

// Conversions whose output changes every second.
const SECONDS_RE = /%[-_0^#OE]*[STrXcs]/;

// Clock:
//  - clock-on-right: the stock date menu button moves from the center box to
//    the very end of the right box (after quickSettings).
//  - clock-format: our own label inside the date menu button, formatted with
//    GLib.DateTime; the stock _clockDisplay is hidden while ours shows.
//    Clicking still opens the stock calendar/notifications menu.
//  - Another extension that replaces the clock label (date-menu-formatter
//    takes _clockDisplay out of the box and inserts its own label) wins: we
//    hide our label while a foreign label sits in the box and never touch
//    the stock label's text.
//  - services.panelExtras 'clock': a label-only clock for secondary bars.
export class ClockWidget extends Widget {
    enable() {
        this._dateMenu = Main.panel.statusArea.dateMenu ?? null;
        if (!this._dateMenu) {
            this.log.warn('no dateMenu in the panel; clock widget off');
            return;
        }
        this._stockLabel = this._dateMenu._clockDisplay ?? null;
        this._box = this._dateMenu.get_children()
            .find(c => c.has_style_class_name?.('clock-display-box')) ??
            this._dateMenu.get_first_child();

        this._interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._secondaryLabels = new Set();
        this._foreignLabel = null;
        this._text = '';
        this._hidStock = false;
        this._savedLabelActor = this._dateMenu.label_actor;

        this._label = new St.Label({
            style_class: `clock ${CSS_PREFIX}-clock`,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._label.clutter_text.y_align = Clutter.ActorAlign.CENTER;
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        if (this._stockLabel && this._stockLabel.get_parent() === this._box)
            this._box.insert_child_above(this._label, this._stockLabel);
        else
            this._box.insert_child_at_index(this._label, Math.min(1, this._box.get_n_children()));

        this.connections.connect(this._box, 'child-added', () => this._syncOwner());
        this.connections.connect(this._box, 'child-removed', () => this._syncOwner());
        // When the Shell shuts down it destroys the panel while we are still
        // enabled; stop reacting to its children from then on.
        this.connections.connect(this._box, 'destroy', () => {
            this._boxGone = true;
            this.connections.disconnectObject(this._box);
        });
        for (const key of DESKTOP_KEYS) {
            if (this._interface.settings_schema.has_key(key))
                this.connections.connect(this._interface, `changed::${key}`, () => this._restart());
        }
        this.onSetting('clock-format', () => this._restart());
        this.onSetting('clock-on-right', () => this._syncPosition());
        // The stock wall clock notices suspend/resume and time zone changes;
        // use its notifications to resync our own ticker.
        if (this._dateMenu._clock) {
            this.connections.connect(this._dateMenu._clock, 'notify::clock', () => this._onWallClock());
            this.connections.connect(this._dateMenu._clock, 'notify::timezone', () => this._restart());
        }

        // A session mode update (lock/unlock) makes the Panel put the date
        // menu back in the center box; move it again afterwards.
        this.onSessionUpdated(() => {
            if (this._moved && this._dateMenu.container.get_parent() !== Main.panel._rightBox) {
                this._moved = false;
                this._origParent = null;
            }
            this._syncPosition();
            this._syncOwner();
        });

        this._syncOwner();
        this._restart();
        this._syncPosition();

        this.module.services.panelExtras.register('clock', {
            box: 'right',
            order: 100,
            create: () => this._createSecondary(),
        });
        this._registered = true;
    }

    disable() {
        if (this._registered)
            this.module.services.panelExtras.unregister('clock');
        this._registered = false;
        super.disable();
        if (!this._dateMenu)
            return;

        this._restorePosition();
        if (this._hidStock && this._stockLabel)
            this._stockLabel.visible = this._savedStockVisible;
        this._hidStock = false;
        this._dateMenu.label_actor = this._savedLabelActor;
        if (!this._boxGone)
            this._label.destroy();
        this._label = null;
        this._secondaryLabels.clear();
        this._foreignLabel = null;
        this._interface = null;
        this._dateMenu = null;
        this._stockLabel = null;
        this._box = null;
    }

    // --- who shows the time -------------------------------------------------

    _findForeignLabel() {
        return this._box.get_children().find(c =>
            c instanceof St.Label &&
            c !== this._label &&
            c !== this._stockLabel &&
            c.visible) ?? null;
    }

    _syncOwner() {
        if (this._boxGone || !this._label)
            return;
        const foreign = this._findForeignLabel();
        if (foreign !== this._foreignLabel) {
            if (this._foreignLabel)
                this.connections.disconnectObject(this._foreignLabel);
            this._foreignLabel = foreign;
            if (foreign) {
                this.log.log('another extension replaced the clock label; leaving the clock to it');
                this.connections.connect(foreign, 'notify::text', () => this._pushSecondary());
                this.connections.connect(foreign, 'destroy', () => {
                    this._foreignLabel = null;
                    this._syncOwner();
                });
            }
        }

        if (foreign) {
            this._label.hide();
            this._showStock();
        } else {
            this._label.show();
            this._hideStock();
        }
        this._dateMenu.label_actor = foreign ?? (this._label.visible ? this._label : this._savedLabelActor);
        this._pushSecondary();
    }

    _hideStock() {
        if (!this._stockLabel || this._hidStock)
            return;
        this._savedStockVisible = this._stockLabel.visible;
        this._stockLabel.visible = false;
        this._hidStock = true;
    }

    _showStock() {
        if (!this._stockLabel || !this._hidStock)
            return;
        this._stockLabel.visible = this._savedStockVisible;
        this._hidStock = false;
    }

    // --- formatting and ticking ---------------------------------------------

    _desktopFormat() {
        const s = this._interface;
        const h24 = s.get_string('clock-format') !== '12h';
        let time = h24 ? '%H:%M' : '%-l:%M';
        if (s.get_boolean('clock-show-seconds'))
            time += ':%S';
        if (!h24)
            time += ' %p';
        let date = s.get_boolean('clock-show-date') ? '%b %-d' : '';
        if (s.get_boolean('clock-show-weekday'))
            date = date ? `%a ${date}` : '%a';
        return date ? `${date}  ${time}` : time;
    }

    _format() {
        const fmt = getString(this.settings, 'clock-format', '');
        return fmt.trim() === '' ? this._desktopFormat() : fmt;
    }

    _now() {
        // Same as GLib.DateTime.new_now_local(), but in the wall clock's time
        // zone, which follows time zone changes without a restart.
        const tz = this._dateMenu._clock?.timezone ?? null;
        return tz ? GLib.DateTime.new_now(tz) : GLib.DateTime.new_now_local();
    }

    _restart() {
        this._fmt = this._format();
        this._everySecond = SECONDS_RE.test(this._fmt);
        this._update();
        this._schedule();
    }

    // The wall clock ticks every minute: refresh the text, and reschedule
    // only when our own timer is late (after suspend, the monotonic timer
    // lags behind the real time).
    _onWallClock() {
        this._update();
        if (GLib.get_real_time() > (this._dueUs ?? 0) + GLib.USEC_PER_SEC)
            this._schedule();
    }

    _update() {
        const now = this._now();
        let text = null;
        try {
            text = now.format(this._fmt);
        } catch (e) {
            this.log.warn(`bad clock-format '${this._fmt}':`, e.message);
        }
        this._text = text ?? this._dateMenu._clock?.clock ?? '';
        this._label.text = this._text;
        this._pushSecondary();
    }

    // Wakes up right after the next minute (or second) boundary.
    _schedule() {
        this._tickId = this.removeTimeout(this._tickId);
        const now = this._now();
        const msInSecond = Math.floor(now.get_microsecond() / 1000);
        const ms = this._everySecond
            ? 1000 - msInSecond
            : (60 - now.get_second()) * 1000 - msInSecond;
        this._dueUs = GLib.get_real_time() + (Math.max(ms, 1) + 5) * 1000;
        this._tickId = this.timeout(Math.max(ms, 1) + 5, () => {
            this._tickId = 0;
            this._update();
            this._schedule();
            return GLib.SOURCE_REMOVE;
        });
    }

    // --- position -----------------------------------------------------------

    _syncPosition() {
        if (getBoolean(this.settings, 'clock-on-right', true))
            this._moveToRight();
        else
            this._restorePosition();
    }

    _moveToRight() {
        const container = this._dateMenu.container;
        if (this._moved)
            return;
        const parent = container.get_parent();
        this._origParent = parent;
        this._origIndex = parent ? parent.get_children().indexOf(container) : -1;
        parent?.remove_child(container);
        Main.panel._rightBox.add_child(container);
        this._moved = true;
    }

    _restorePosition() {
        if (!this._moved)
            return;
        this._moved = false;
        const container = this._dateMenu.container;
        const parent = this._origParent;
        this._origParent = null;
        if (!parent)
            return;
        const current = container.get_parent();
        if (current === parent)
            return;
        current?.remove_child(container);
        const index = Math.max(0, Math.min(this._origIndex, parent.get_n_children()));
        parent.insert_child_at_index(container, index);
    }

    // --- secondary bars -----------------------------------------------------

    _displayText() {
        return this._foreignLabel?.text ?? this._text;
    }

    _pushSecondary() {
        const text = this._displayText();
        for (const label of this._secondaryLabels)
            label.text = text;
    }

    _createSecondary() {
        const label = new St.Label({
            style_class: 'clock',
            text: this._displayText(),
            y_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        const button = new St.Bin({
            style_class: `panel-button clock-display ${CSS_PREFIX}-clock-button`,
            child: label,
        });
        this._secondaryLabels.add(label);
        label.connect('destroy', () => this._secondaryLabels?.delete(label));
        return button;
    }
}
