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

// Longest wait for the menu's grab to end and the window to take the keyboard.
const FOCUS_TIMEOUT_MS = 600;
// Lets the app handle the keyboard enter (and refocus its field) first.
const FOCUS_SETTLE_MS = 120;

let device = null;

function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

// Resolves once the menu's grab ended (or after a timeout) and `window` has the
// keyboard again, focusing it if the menu left the focus elsewhere.
export async function waitForWindowFocus(window) {
    const end = GLib.get_monotonic_time() + FOCUS_TIMEOUT_MS * 1000;
    while (global.stage.get_grab_actor() && GLib.get_monotonic_time() < end)
        await sleep(20);
    try {
        // A bar button left with the key focus keeps the keyboard in the Shell.
        if (!global.stage.get_grab_actor() && global.stage.key_focus)
            global.stage.set_key_focus(null);
        if (window && global.display.focus_window !== window &&
            window.get_workspace?.() === global.workspace_manager.get_active_workspace())
            window.activate(global.get_current_time());
    } catch {}
    await sleep(FOCUS_SETTLE_MS);
}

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
