import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {BananaModule} from '../../shared/module.js';
import {MenuBackend} from '../backend/index.js';
import {FakeMenuSource} from './fakeSource.js';
import {MenuBar} from './menubar.js';
import {Timers} from './timers.js';
import {HoverSwitch} from './hoverSwitch.js';

// Global menu bar: the focused app's name and menus in the left box (bar in
// menubar.js). BANANA_FAKE_MENUS=1 in the Shell's environment fakes every window's menu.

const SOURCE_CHANGED_DELAY_MS = 150;
// How long the bar keeps the old app's menus while the new source loads,
// so everything switches at once.
const READY_WAIT_MS = 300;
// While a bar menu is open, state changes retry after this, so it doesn't vanish.
const BUSY_RETRY_MS = 300;
const SETTINGS = [
    'show-app-name-bold', 'show-window-menu', 'show-help-search',
    'show-desktop-menu', 'collapse-menus-on-overflow',
];

export class GlobalMenuModule extends BananaModule {
    enable() {
        this._timers = new Timers();
        this._backend = new MenuBackend();
        this._backend.enable();
        this._fake = GLib.getenv('BANANA_FAKE_MENUS') === '1' ? new FakeMenuSource() : null;
        this._source = null;
        this._sourceId = 0;
        this._bars = new Set();
        this._state = {app: null, window: null, source: null, root: []};
        this._hoverSwitch = new HoverSwitch(this.settings);

        this._primary = this._makeBar(Main.panel.menuManager, Main.panel);
        Main.panel._leftBox.insert_child_at_index(this._primary.actor, this._insertIndex());

        this.connections.connect(this.services.focus, 'changed', () => this._refresh());
        this.connections.connect(this._backend, 'menu-changed', (_b, window) => {
            if (this._concerns(window))
                this._refresh();
        });
        for (const key of SETTINGS)
            this.onSetting(key, () => this._push(true));

        this._keys = [];
        this._bind('menubar-shortcut', () => this._activeBar()?.openFirst());
        this._bind('focus-menubar-shortcut', () => this._activeBar()?.focusFirst());
        this._bind('search-menus-shortcut', () => this._activeBar()?.openSearch());

        this.services.panelExtras.register('menubar', {
            box: 'left',
            order: 10,
            create: (_monitor, {menuManager, bar} = {}) => {
                const mb = this._makeBar(menuManager, bar);
                mb.setState(this._state);
                return mb.actor;
            },
        });

        // Clicking the empty desktop shows the Desktop menu (like macOS Finder); GNOME
        // keeps the last window focused, so drop focus here.
        this.connections.connect(global.stage, 'captured-event', (_s, event) => this._onStageEvent(event));

        this._refresh();
    }

    _onStageEvent(event) {
        if (event.type() !== Clutter.EventType.BUTTON_RELEASE ||
            event.get_button() !== Clutter.BUTTON_PRIMARY || Main.overview.visible ||
            !this.settings.get_boolean('show-desktop-menu'))
            return Clutter.EVENT_PROPAGATE;
        try {
            const target = global.stage.get_event_actor(event);
            const onDesktop = target instanceof Meta.BackgroundActor ||
                (target && Main.layoutManager._backgroundGroup?.contains(target));
            if (onDesktop && global.display.focus_window)
                global.display.unset_input_focus?.(event.get_time());
        } catch (e) {
            this.log.error('desktop click failed:', e);
        }
        return Clutter.EVENT_PROPAGATE;
    }

    disable() {
        this.services.panelExtras.unregister('menubar');
        for (const key of this._keys)
            Main.wm.removeKeybinding(key);
        this._keys = [];
        super.disable();
        this._timers.clear();
        this._hoverSwitch.destroy();
        this._hoverSwitch = null;
        this._setSource(null);
        for (const bar of [...this._bars])
            bar.destroy();
        this._bars.clear();
        this._primary = null;
        this._backend.disable();
        this._backend = null;
        this._fake?.destroy();
        this._fake = null;
        this._timers = null;
    }

    // Right after the system menu, or where Activities is when there is none.
    _insertIndex() {
        const box = Main.panel._leftBox;
        const anchor = Main.panel.statusArea['banana-system-menu']?.container ??
            Main.panel.statusArea.activities?.container;
        const index = anchor ? box.get_children().indexOf(anchor) : -1;
        return index >= 0 ? index + 1 : 0;
    }

    _makeBar(manager, panel) {
        this._hoverSwitch.add(manager);
        const bar = new MenuBar({settings: this.settings, manager, panel, timers: this._timers});
        this._bars.add(bar);
        bar.actor.connect('destroy', () => this._bars.delete(bar));
        return bar;
    }

    // The bar on the monitor with the focused window (keyboard shortcuts).
    _activeBar() {
        return this._primary;
    }

    _bind(key, handler) {
        if (!this.settings.settings_schema.has_key(key))
            return;
        Main.wm.addKeybinding(key, this.settings, Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW, () => {
                try {
                    handler();
                } catch (e) {
                    this.log.error(`${key} failed:`, e);
                }
            });
        this._keys.push(key);
    }

    // Whether `window`'s menu change matters for the focused window (itself or its parent).
    _concerns(window) {
        let w = this.services.focus.window;
        for (let depth = 0; w && depth < 5; depth++) {
            if (w === window)
                return true;
            w = w.get_transient_for?.() ?? null;
        }
        return false;
    }

    _refresh() {
        const window = this.services.focus.window;
        let source = null;
        try {
            source = window ? (this._fake ?? this._backend.getMenuForWindow(window)) : null;
        } catch (e) {
            this.log.error('looking up the window menu failed:', e);
        }
        const fresh = source !== this._source;
        this._setSource(source);
        if (fresh && source?.isReady?.() === false) {
            const ready = source.connect('changed', () => {
                if (!source.isReady())
                    return;
                source.disconnect(ready);
                if (this._source === source)
                    this._push(false);
            });
            this._timers.debounce('source-ready', READY_WAIT_MS, () => this._push(false));
            return;
        }
        this._push(false);
    }

    _setSource(source) {
        if (source === this._source)
            return;
        if (this._source && this._sourceId) {
            try {
                this._source.disconnect(this._sourceId);
            } catch {}
        }
        this._source = source;
        this._sourceId = source
            ? source.connect('changed', () =>
                this._timers.debounce('source-changed', SOURCE_CHANGED_DELAY_MS, () => this._push(false)))
            : 0;
    }

    _push(force) {
        if (!this._primary)
            return;
        if ([...this._bars].some(b => b.isMenuOpen())) {
            this._timers.debounce('busy-retry', BUSY_RETRY_MS, () => this._push(force));
            return;
        }
        const window = this.services.focus.window;
        if (!window && !this.settings.get_boolean('show-desktop-menu')) {
            for (const bar of this._bars)
                bar.actor.hide();
            return;
        }
        let root = [];
        try {
            root = this._source?.getRoot() ?? [];
        } catch (e) {
            this.log.error('reading the app menu failed:', e);
        }
        this._state = {app: this.services.focus.app, window, source: this._source, root};
        for (const bar of this._bars) {
            bar.actor.show();
            if (force)
                bar._signature = null;
            bar.setState(this._state);
        }
    }
}
