import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

// Presses a GTK accelerator ('<Control><Shift>s') in the focused window, once the menu closed.

const MODIFIER_KEYS = {
    control: Clutter.KEY_Control_L, ctrl: Clutter.KEY_Control_L, primary: Clutter.KEY_Control_L,
    shift: Clutter.KEY_Shift_L, alt: Clutter.KEY_Alt_L, mod1: Clutter.KEY_Alt_L,
    super: Clutter.KEY_Super_L, meta: Clutter.KEY_Meta_L,
};
// Lets the menu drop its grab and the window take the keyboard again.
const DELAY_MS = 120;
// A new virtual keyboard drops events sent right after it appears.
const FIRST_DELAY_MS = 400;

let device = null;

export function sendAccel(accel) {
    let rest = accel;
    const mods = [];
    for (let m; (m = /^<([^>]+)>/.exec(rest)); rest = rest.slice(m[0].length)) {
        const key = MODIFIER_KEYS[m[1].toLowerCase()];
        if (key)
            mods.push(key);
    }
    // GTK reads '<Primary>Q' as q; an uppercase keyval would add Shift.
    const keyval = Clutter[`KEY_${rest.length === 1 ? rest.toLowerCase() : rest}`];
    if (!keyval)
        return;
    const delay = device ? DELAY_MS : FIRST_DELAY_MS;
    device ??= Clutter.get_default_backend().get_default_seat()
        .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
        if (!device)
            return GLib.SOURCE_REMOVE;
        const t = GLib.get_monotonic_time();
        for (const k of mods)
            device.notify_keyval(t, k, Clutter.KeyState.PRESSED);
        device.notify_keyval(t, keyval, Clutter.KeyState.PRESSED);
        device.notify_keyval(t, keyval, Clutter.KeyState.RELEASED);
        for (const k of [...mods].reverse())
            device.notify_keyval(t, k, Clutter.KeyState.RELEASED);
        return GLib.SOURCE_REMOVE;
    });
}

export function dropKeyboard() {
    device = null;
}
