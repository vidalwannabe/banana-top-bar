// Built-in menus (app, Window, Go, desktop) as action lists for popups and Help search:
// {label, run, sensitive?, ornament?, accel?} or {separator: true}.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {makeLogger} from '../../shared/log.js';
import {findSpecialItem} from './logic.js';

const log = makeLogger('menu-ui');
const SEPARATOR = {separator: true};
const {Ornament} = PopupMenu;

const fmt = (template, value) => template.replace('%s', value);

function isAlive(window) {
    try {
        return !!window && !!window.get_compositor_private();
    } catch {
        return false;
    }
}

function isNormal(window) {
    return !window.skip_taskbar &&
        window.get_window_type() !== Meta.WindowType.DESKTOP &&
        window.get_window_type() !== Meta.WindowType.DOCK;
}

function workspaceWindows() {
    const workspace = global.workspace_manager.get_active_workspace();
    return global.display.sort_windows_by_stacking(workspace.list_windows())
        .filter(isNormal);
}

// The app's normal windows, oldest first (stable order for the Window menu).
export function appWindows(app) {
    try {
        return (app?.get_windows() ?? []).filter(isNormal)
            .sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
    } catch {
        return [];
    }
}

function windowTitle(window) {
    return window.get_title() || window.get_wm_class() || _('Untitled');
}

export function appName(app, window) {
    try {
        return app?.get_name() || window?.get_wm_class() || window?.get_title() || _('App');
    } catch {
        return _('App');
    }
}

function minimizeAll(windows) {
    for (const w of windows) {
        if (w.can_minimize() && !w.minimized)
            w.minimize();
    }
}

function showAllWindows() {
    for (const w of workspaceWindows()) {
        if (w.minimized)
            w.unminimize();
    }
}

function raiseAll(windows, focus) {
    const time = global.get_current_time();
    windows = global.display.sort_windows_by_stacking(windows);
    for (const w of windows) {
        if (w.minimized)
            w.unminimize();
        w.raise();
    }
    const target = focus && windows.includes(focus) ? focus : windows.at(-1);
    if (target)
        Main.activateWindow(target, time);
}

function toggleMaximize(window) {
    if (window.get_maximized() === Meta.MaximizeFlags.BOTH)
        window.unmaximize(Meta.MaximizeFlags.BOTH);
    else
        window.maximize(Meta.MaximizeFlags.BOTH);
}

// Half of the work area of the window's monitor.
function tile(window, side) {
    if (window.is_fullscreen())
        window.unmake_fullscreen();
    if (window.get_maximized())
        window.unmaximize(Meta.MaximizeFlags.BOTH);
    const area = window.get_work_area_current_monitor();
    const width = Math.floor(area.width / 2);
    const x = side === 'left' ? area.x : area.x + area.width - width;
    window.move_resize_frame(true, x, area.y, width, area.height);
}

function moveToNextMonitor(window) {
    const n = global.display.get_n_monitors();
    if (n > 1)
        window.move_to_monitor((window.get_monitor() + 1) % n);
}

function launchSettings(desktopId) {
    const app = Shell.AppSystem.get_default().lookup_app(desktopId);
    if (!app) {
        log.warn(`${desktopId} not found`);
        return;
    }
    Main.overview.hide();
    app.activate();
}

export function openUri(uri) {
    const context = global.create_app_launch_context(0, -1);
    Gio.AppInfo.launch_default_for_uri_async(uri, context, null, (_o, res) => {
        try {
            Gio.AppInfo.launch_default_for_uri_finish(res);
        } catch (e) {
            log.error(`opening ${uri} failed:`, e);
        }
    });
    Main.overview.hide();
}

// The focused app's menu (macOS: the bold app name); state: {app, window, source, root}.
export function appMenuActions(state) {
    const {app, window, source, root} = state;
    const name = appName(app, window);
    const actions = [];
    const special = kind => {
        try {
            return source && !source.ownsSpecials ? findSpecialItem(root, kind) : null;
        } catch {
            return null;
        }
    };
    const about = special('about');
    const prefs = special('preferences');
    if (about) {
        actions.push({label: fmt(_('About %s'), name), run: () => source.activate(about),
            sensitive: about.enabled !== false});
    }
    if (prefs) {
        actions.push({label: _('Settings…'), run: () => source.activate(prefs),
            sensitive: prefs.enabled !== false, accel: prefs.accel ?? null});
    }
    if (actions.length)
        actions.push(SEPARATOR);

    const windows = () => app ? appWindows(app) : [window].filter(isAlive);
    actions.push({label: fmt(_('Hide %s'), name), run: () => minimizeAll(windows())});
    actions.push({
        label: _('Hide Others'),
        run: () => {
            const mine = new Set(windows());
            minimizeAll(workspaceWindows().filter(w => !mine.has(w)));
        },
    });
    actions.push({label: _('Show All'), run: showAllWindows});
    actions.push(SEPARATOR);

    let canNew = false;
    try {
        // Skipped when the app's own menu already has one.
        canNew = !!app?.can_open_new_window() &&
            !(source?.ownsSpecials && findSpecialItem(root, 'newWindow'));
    } catch {}
    if (canNew) {
        actions.push({
            label: _('New Window'),
            run: () => {
                Main.overview.hide();
                app.open_new_window(-1);
            },
        });
    }
    if (app) {
        actions.push({label: fmt(_('Quit %s'), name), run: () => app.request_quit()});
    } else if (window) {
        actions.push({
            label: _('Close Window'),
            run: () => isAlive(window) && window.delete(global.get_current_time()),
        });
    }
    return actions;
}

// windowList: false drops the window list when the app's own Window menu has it.
export function windowMenuActions(state, {windowList = true} = {}) {
    const {app, window} = state;
    if (!isAlive(window))
        return [];
    const actions = [];
    const guard = fn => () => isAlive(window) && fn();
    const canResize = window.allows_move() && window.allows_resize();

    actions.push({label: _('Minimize'), run: guard(() => window.minimize()),
        sensitive: window.can_minimize(), ornament: Ornament.NONE});
    actions.push({label: _('Zoom'), run: guard(() => toggleMaximize(window)),
        sensitive: window.can_maximize(), ornament: Ornament.NONE});
    actions.push({label: _('Tile Window to Left of Screen'), run: guard(() => tile(window, 'left')),
        sensitive: canResize, ornament: Ornament.NONE});
    actions.push({label: _('Tile Window to Right of Screen'), run: guard(() => tile(window, 'right')),
        sensitive: canResize, ornament: Ornament.NONE});
    if (global.display.get_n_monitors() > 1) {
        actions.push({label: _('Move to Next Monitor'), run: guard(() => moveToNextMonitor(window)),
            sensitive: window.allows_move(), ornament: Ornament.NONE});
    }
    const above = window.is_above();
    actions.push({
        label: _('Always on Top'),
        run: guard(() => (window.is_above() ? window.unmake_above() : window.make_above())),
        ornament: above ? Ornament.CHECK : Ornament.NONE,
        sensitive: window.get_maximized() !== Meta.MaximizeFlags.BOTH,
    });
    actions.push(SEPARATOR);

    const windows = app ? appWindows(app) : [window];
    actions.push({label: _('Bring All to Front'),
        run: () => raiseAll(windows.filter(isAlive), window), ornament: Ornament.NONE});
    if (windowList && windows.length) {
        actions.push(SEPARATOR);
        for (const w of windows) {
            actions.push({
                label: windowTitle(w),
                run: () => isAlive(w) && Main.activateWindow(w, global.get_current_time()),
                ornament: w === window ? Ornament.CHECK : Ornament.NONE,
                searchable: false,
            });
        }
    }
    return actions;
}

// Desktop mode (no focused window): the "Desktop" menu.
export function desktopMenuActions() {
    const actions = [{label: _('Show All'), run: showAllWindows}];
    if (Main.sessionMode.allowSettings) {
        actions.push(SEPARATOR);
        actions.push({label: _('Change Background…'),
            run: () => launchSettings('gnome-background-panel.desktop')});
        actions.push({label: _('Display Settings'),
            run: () => launchSettings('gnome-display-panel.desktop')});
        actions.push({label: _('Settings'),
            run: () => launchSettings('org.gnome.Settings.desktop')});
    }
    return actions;
}

function dirUri(path) {
    return path ? Gio.File.new_for_path(path).get_uri() : null;
}

// Desktop mode: the Go menu with the usual places.
export function goMenuActions() {
    const home = GLib.get_home_dir();
    const special = dir => {
        const path = GLib.get_user_special_dir(dir);
        return path && path !== home ? path : null;
    };
    const places = [
        [_('Home'), home],
        [_('Documents'), special(GLib.UserDirectory.DIRECTORY_DOCUMENTS)],
        [_('Downloads'), special(GLib.UserDirectory.DIRECTORY_DOWNLOAD)],
        [_('Pictures'), special(GLib.UserDirectory.DIRECTORY_PICTURES)],
        [_('Music'), special(GLib.UserDirectory.DIRECTORY_MUSIC)],
        [_('Videos'), special(GLib.UserDirectory.DIRECTORY_VIDEOS)],
    ];
    const actions = places.filter(([, path]) => path)
        .map(([label, path]) => ({label, run: () => openUri(dirUri(path))}));
    actions.push(SEPARATOR);
    actions.push({label: _('Trash'), run: () => openUri('trash:///')});
    return actions;
}

// Desktop mode: the Window menu.
export function desktopWindowActions() {
    return [{label: _('Bring All to Front'), run: () => raiseAll(workspaceWindows(), null)}];
}
