/** @file A row that shows a keyboard shortcut and a dialog that records a new one. */
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gtk from 'gi://Gtk';
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {resetButton} from './rows.js';

/**
 * A row for a shortcut key (type `as`; the first accelerator is the one
 * shown and edited). Activating the row opens the capture dialog.
 */
export function shortcutRow(ctx, key, title) {
    const {settings} = ctx;
    const label = new Gtk.ShortcutLabel({
        disabled_text: _('Disabled'),
        valign: Gtk.Align.CENTER,
    });
    const row = new Adw.ActionRow({title, activatable: true});
    row.add_suffix(label);
    row.add_suffix(resetButton(ctx, key, _('Reset to default')));

    const sync = () => {
        label.accelerator = settings.get_strv(key)[0] ?? '';
    };
    sync();
    ctx.onSetting(key, sync);

    row.connect('activated', () => captureShortcut(row, title, accelerator => {
        settings.set_strv(key, accelerator ? [accelerator] : []);
    }));
    return row;
}

const FUNCTION_KEYS = [Gdk.KEY_F1, Gdk.KEY_F35];
// Keys that work alone, without a modifier.
const LONE_KEYS = new Set([Gdk.KEY_Print, Gdk.KEY_Pause, Gdk.KEY_Scroll_Lock, Gdk.KEY_Menu]);

/** The key at the base level of the current layout, so Shift+/ reads as Shift+slash. */
function baseKeyval(controller, keyval, keycode) {
    const event = controller.get_current_event();
    const display = controller.get_widget()?.get_display();
    if (event && display) {
        const [found, keys, keyvals] = display.map_keycode(keycode);
        if (found) {
            const layout = event.get_layout();
            const index = keys.findIndex(k => k.group === layout && k.level === 0);
            if (index >= 0 && keyvals[index])
                keyval = keyvals[index];
        }
    }
    if (keyval === Gdk.KEY_ISO_Left_Tab)
        keyval = Gdk.KEY_Tab;
    return Gdk.keyval_to_lower(keyval);
}

function worksAlone(keyval) {
    return (keyval >= FUNCTION_KEYS[0] && keyval <= FUNCTION_KEYS[1]) ||
        LONE_KEYS.has(keyval) ||
        // XF86 multimedia and hardware keys.
        (keyval >= 0x1008ff00 && keyval <= 0x1008ffff);
}

/**
 * Read one key press.
 *
 * @returns {{action: 'cancel'|'clear'|'wait'|'invalid'|'set', accelerator?: string}}
 */
function readKeyPress(controller, keyval, keycode, state) {
    const mask = state & Gtk.accelerator_get_default_mod_mask() & ~Gdk.ModifierType.LOCK_MASK;
    if (mask === 0 && keyval === Gdk.KEY_Escape)
        return {action: 'cancel'};
    if (mask === 0 && keyval === Gdk.KEY_BackSpace)
        return {action: 'clear'};

    const base = baseKeyval(controller, keyval, keycode);
    // A modifier on its own: keep waiting for the rest of the shortcut.
    if (!Gtk.accelerator_valid(base, mask))
        return {action: 'wait'};
    const shiftOnly = mask === Gdk.ModifierType.SHIFT_MASK && Gdk.keyval_to_unicode(base) !== 0;
    if ((mask === 0 || shiftOnly) && !worksAlone(base))
        return {action: 'invalid'};

    return {action: 'set', accelerator: Gtk.accelerator_name_with_keycode(null, base, keycode, mask)};
}

/** Show a dialog that records a shortcut and passes it (or '' to disable) to onDone. */
function captureShortcut(parent, title, onDone) {
    const prompt = new Gtk.Label({
        label: _('Press the new shortcut for “%s”.').replace('%s', title),
        wrap: true,
        justify: Gtk.Justification.CENTER,
    });
    const hint = new Gtk.Label({
        label: _('Escape cancels. Backspace disables the shortcut. ' +
            'Shortcuts that GNOME already uses, such as Super+L, may not reach this window.'),
        wrap: true,
        justify: Gtk.Justification.CENTER,
        css_classes: ['dim-label'],
    });
    const error = new Gtk.Label({
        label: _('Add Ctrl, Alt or Super to this key, or use a function key.'),
        wrap: true,
        justify: Gtk.Justification.CENTER,
        css_classes: ['error'],
        visible: false,
    });
    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 12,
        margin_top: 12,
        margin_bottom: 24,
        margin_start: 24,
        margin_end: 24,
        valign: Gtk.Align.CENTER,
        focusable: true,
    });
    box.append(new Gtk.Image({icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic', pixel_size: 64, css_classes: ['dim-label']}));
    box.append(prompt);
    box.append(hint);
    box.append(error);

    const toolbar = new Adw.ToolbarView({content: box});
    toolbar.add_top_bar(new Adw.HeaderBar());
    const dialog = new Adw.Dialog({
        title: _('Set Shortcut'),
        child: toolbar,
        content_width: 420,
    });
    dialog.focus_widget = box;

    // Capture phase: see the keys before any widget in the dialog acts on them.
    const keys = new Gtk.EventControllerKey({propagation_phase: Gtk.PropagationPhase.CAPTURE});
    keys.connect('key-pressed', (controller, keyval, keycode, state) => {
        const {action, accelerator} = readKeyPress(controller, keyval, keycode, state);
        // The error describes the last key only; a modifier press keeps it.
        if (action !== 'wait')
            error.visible = action === 'invalid';
        switch (action) {
        case 'cancel':
            dialog.close();
            break;
        case 'clear':
            dialog.close();
            onDone('');
            break;
        case 'invalid':
            error.visible = true;
            break;
        case 'set':
            dialog.close();
            onDone(accelerator);
            break;
        }
        return Gdk.EVENT_STOP;
    });
    dialog.add_controller(keys);
    dialog.present(parent);
}
