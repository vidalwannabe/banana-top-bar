import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

// Own class, always present on secondary bars on top of the classes mirrored
// from Main.panel.
export const BAR_CLASS = 'banana-displays-bar';

// A bar for one non-primary monitor. It uses the widget name 'panel' so the
// theme's `#panel` rules (height, background, `.panel-button`) apply exactly as
// they do to Main.panel. Layout follows Main.panel: left and right boxes at the
// edges, the center box centered on the monitor's work area.
export const SecondaryBar = GObject.registerClass(
class BananaSecondaryBar extends St.Widget {
    _init(monitor) {
        super._init({
            name: 'panel',
            style_class: BAR_CLASS,
            reactive: true,
        });
        // Paint the bar as one layer, so lowering its opacity dims it as a
        // whole (same as Main.panel).
        this.set_offscreen_redirect(Clutter.OffscreenRedirect.ALWAYS);

        this.monitorIndex = monitor.index;
        this.menuManager = new PopupMenu.PopupMenuManager(this);

        this._leftBox = new St.BoxLayout({name: 'panelLeft'});
        this.add_child(this._leftBox);
        this._centerBox = new St.BoxLayout({name: 'panelCenter'});
        this.add_child(this._centerBox);
        this._rightBox = new St.BoxLayout({name: 'panelRight'});
        this.add_child(this._rightBox);

        this.setMonitor(monitor);
    }

    setMonitor(monitor) {
        this.monitorIndex = monitor.index;
        this._monitorWidth = monitor.width;
        this.set_position(monitor.x, monitor.y);
        this.set_width(monitor.width);
        this.queue_relayout();
    }

    getBox(name) {
        switch (name) {
        case 'left':
            return this._leftBox;
        case 'center':
            return this._centerBox;
        case 'right':
            return this._rightBox;
        default:
            return null;
        }
    }

    vfunc_get_preferred_width(_forHeight) {
        return [0, this._monitorWidth ?? 0];
    }

    vfunc_allocate(box) {
        this.set_allocation(box);

        const allocWidth = box.x2 - box.x1;
        const allocHeight = box.y2 - box.y1;

        const [, leftNaturalWidth] = this._leftBox.get_preferred_width(-1);
        const [, centerNaturalWidth] = this._centerBox.get_preferred_width(-1);
        const [, rightNaturalWidth] = this._rightBox.get_preferred_width(-1);

        const centerWidth = centerNaturalWidth;

        // Center relative to the work area, like Main.panel does.
        let centerOffset = 0;
        const monitor = Main.layoutManager.monitors[this.monitorIndex];
        if (monitor) {
            try {
                const workArea = Main.layoutManager.getWorkAreaForMonitor(this.monitorIndex);
                centerOffset = 2 * (workArea.x - monitor.x) + workArea.width - monitor.width;
            } catch {
                centerOffset = 0;
            }
        }

        const sideWidth = Math.max(0, (allocWidth - centerWidth + centerOffset) / 2);
        const rtl = this.get_text_direction() === Clutter.TextDirection.RTL;
        const childBox = new Clutter.ActorBox();

        childBox.y1 = 0;
        childBox.y2 = allocHeight;
        if (rtl) {
            childBox.x1 = Math.max(allocWidth - Math.min(Math.floor(sideWidth), leftNaturalWidth), 0);
            childBox.x2 = allocWidth;
        } else {
            childBox.x1 = 0;
            childBox.x2 = Math.min(Math.floor(sideWidth), leftNaturalWidth);
        }
        this._leftBox.allocate(childBox);

        childBox.x1 = Math.ceil(sideWidth);
        childBox.x2 = childBox.x1 + centerWidth;
        this._centerBox.allocate(childBox);

        if (rtl) {
            childBox.x1 = 0;
            childBox.x2 = Math.min(Math.floor(sideWidth), rightNaturalWidth);
        } else {
            childBox.x1 = Math.max(allocWidth - Math.min(Math.floor(sideWidth), rightNaturalWidth), 0);
            childBox.x2 = allocWidth;
        }
        this._rightBox.allocate(childBox);
    }

    vfunc_key_press_event(event) {
        if (event.get_key_symbol() === Clutter.KEY_Escape) {
            global.display.focus_default_window(event.get_time());
            return Clutter.EVENT_STOP;
        }
        return super.vfunc_key_press_event(event);
    }
});
