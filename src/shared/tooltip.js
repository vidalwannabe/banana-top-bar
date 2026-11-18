import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const DELAY_MS = 600;

// A name label under a bar button while the pointer rests on it.
//   addTooltip(button, () => text)   // button: a PanelMenu.Button
// The label hides when the pointer leaves, a menu opens or the button is
// pressed, and goes away with the button.
export function addTooltip(button, getText) {
    let label = null;
    let timeoutId = 0;

    const hide = () => {
        if (timeoutId) {
            GLib.source_remove(timeoutId);
            timeoutId = 0;
        }
        label?.hide();
    };
    const show = () => {
        timeoutId = 0;
        let text = '';
        try {
            text = getText() ?? '';
        } catch {}
        if (!text || !button.hover || button.menu?.isOpen || !button.mapped)
            return;
        if (!label) {
            label = new St.Label({style_class: 'dash-label banana-tooltip'});
            Main.uiGroup.add_child(label);
        }
        label.text = text;
        label.show();
        const [x, y] = button.get_transformed_position();
        const [w, h] = button.get_transformed_size();
        const [, tw] = label.get_preferred_width(-1);
        const monitor = Main.layoutManager.findMonitorForActor(button) ?? Main.layoutManager.primaryMonitor;
        const left = Math.max(monitor.x, Math.min(x + (w - tw) / 2, monitor.x + monitor.width - tw));
        label.set_position(Math.round(left), Math.round(y + h + 4));
    };

    button.connect('notify::hover', () => {
        if (button.hover && !timeoutId)
            timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DELAY_MS, () => {
                show();
                return GLib.SOURCE_REMOVE;
            });
        else if (!button.hover)
            hide();
    });
    button.connect('button-press-event', () => {
        hide();
        return false;
    });
    button.menu?.connect?.('open-state-changed', () => hide());
    button.connect('destroy', () => {
        hide();
        label?.destroy();
        label = null;
    });
}
