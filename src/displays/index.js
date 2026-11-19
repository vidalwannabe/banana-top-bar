import Clutter from 'gi://Clutter';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as CtrlAltTab from 'resource:///org/gnome/shell/ui/ctrlAltTab.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {BananaModule} from '../shared/module.js';
import {BAR_CLASS, SecondaryBar} from './secondaryBar.js';

// Opacity of a bar on a monitor without the focused window (~0.6).
const DIM_OPACITY = 153;
const FULL_OPACITY = 255;
const DIM_DURATION = 200;

// Mirrored from Main.panel to every secondary bar, so the theme and the
// appearance module's classes and inline style show on every monitor.
const MIRRORED_PROPS = ['style-class', 'style', 'pseudo-class'];

// A bar on every monitor:
//  - `bar-on-all-monitors`: one SecondaryBar per non-primary monitor, filled
//    from services.panelExtras and styled like Main.panel.
//  - `dim-inactive-monitor`: the contents (left/center/right boxes) of bars on
//    monitors without the focused window, Main.panel included, are drawn at
//    DIM_OPACITY. The bar actors' own opacity is left to appearance/auto-hide.
//
// Factory call (extends the contract in src/shared/panelExtras.js):
//
//   actor = factory.create(monitorIndex, {menuManager, bar})
//
//   monitorIndex  index in Main.layoutManager.monitors of the bar's monitor
//   menuManager   the bar's PopupMenu.PopupMenuManager; a factory whose actor
//                 holds several PanelMenu.Buttons (the menubar) calls
//                 menuManager.addMenu(button.menu) for each, so hovering
//                 between menus works on that bar. Menus remove themselves
//                 from the manager when destroyed.
//   bar           the SecondaryBar (St.Widget) the actor goes into
//
// Factories may ignore the second argument. If the returned actor is a
// PanelMenu.Button, this module already adds its .menu (and re-adds it on
// 'menu-set'); the factory does not need to.
export class DisplaysModule extends BananaModule {
    enable() {
        // [{bar: SecondaryBar, items: [{id, actor, root}]}]
        this._bars = [];
        // Last opacity target per actor, so dimming only eases on changes.
        this._opacityTargets = new Map();
        this._lastActiveMonitor = Main.layoutManager.primaryIndex;

        const focus = this.services?.focus ?? null;
        const extras = this.services?.panelExtras ?? null;

        this.connections.connect(Main.layoutManager, 'monitors-changed',
            () => this._safe('monitors-changed', () => this._rebuild()));
        if (extras) {
            this.connections.connect(extras, 'changed',
                () => this._safe('panel extras changed', () => this._populateAll()));
        }
        for (const prop of MIRRORED_PROPS) {
            this.connections.connect(Main.panel, `notify::${prop}`,
                () => this._safe('style sync', () => this._syncStyleAll()));
        }

        const updateDim = () => this._safe('dim', () => this._updateDim());
        if (focus)
            this.connections.connect(focus, 'changed', updateDim);
        else
            this.connections.connect(global.display, 'notify::focus-window', updateDim);
        // The focused window can move to another monitor without a focus change.
        this.connections.connect(global.display, 'window-entered-monitor', (_d, _i, win) => {
            if (win && win === this._focusWindow())
                updateDim();
        });
        this.connections.connect(Main.overview, 'showing', updateDim);
        this.connections.connect(Main.overview, 'hidden', updateDim);

        this.onSetting('bar-on-all-monitors', () => this._safe('setting', () => this._rebuild()));
        this.onSetting('dim-inactive-monitor', updateDim);

        this._rebuild();
    }

    disable() {
        super.disable();
        this._destroyBars();
        if (this._opacityTargets)
            this._restorePanelBoxes();
        this._opacityTargets = null;
        this._bars = null;
    }

    // ---- helpers ----

    _safe(what, fn) {
        try {
            fn();
        } catch (e) {
            this.log.error(`${what}:`, e);
        }
    }

    _getBool(key, fallback) {
        try {
            if (this.settings.settings_schema.has_key(key))
                return this.settings.get_boolean(key);
        } catch {}
        return fallback;
    }

    _focusWindow() {
        const focus = this.services?.focus;
        return focus ? focus.window : global.display.focus_window;
    }

    // ---- bars ----

    _rebuild() {
        this._destroyBars();

        const monitors = Main.layoutManager.monitors ?? [];
        const primary = Main.layoutManager.primaryIndex;
        if (this._lastActiveMonitor < 0 || this._lastActiveMonitor >= monitors.length)
            this._lastActiveMonitor = primary;

        if (this._getBool('bar-on-all-monitors', true)) {
            for (const monitor of monitors) {
                if (monitor.index === primary)
                    continue;
                this._safe(`bar for monitor ${monitor.index}`, () => this._createBar(monitor));
            }
        }
        this._updateDim();
    }

    _createBar(monitor) {
        const bar = new SecondaryBar(monitor);
        const record = {bar, items: []};
        // Pushed first, so _destroyBars() cleans up even if a later step throws.
        this._bars.push(record);
        this._syncStyle(bar);

        Main.layoutManager.addChrome(bar, {affectsStruts: true, trackFullscreen: true});
        // addChrome() picks the monitor from the actor's on-screen box, which is
        // not allocated yet; set the first visibility from the known monitor.
        bar.visible = !(global.window_group.visible && monitor.inFullscreen);

        // Ctrl+Alt+Tab can move keyboard focus to this bar; the group is
        // removed automatically when the bar is destroyed.
        Main.ctrlAltTabManager.addGroup(bar, _('Top Bar'), 'shell-focus-top-bar-symbolic',
            {sortGroup: CtrlAltTab.SortGroup.TOP});

        this._populate(record);
    }

    _destroyBars() {
        for (const record of this._bars ?? []) {
            this._safe('destroy bar', () => {
                record.bar.menuManager.activeMenu?.close();
                this._clearItems(record);
                for (const box of this._boxesOf(record.bar))
                    this._opacityTargets?.delete(box);
                record.bar.destroy();
            });
        }
        if (this._bars)
            this._bars = [];
    }

    // ---- widgets from services.panelExtras ----

    _populateAll() {
        for (const record of this._bars)
            this._populate(record);
    }

    _populate(record) {
        record.bar.menuManager.activeMenu?.close();
        this._clearItems(record);
        const factories = this.services?.panelExtras?.list() ?? [];
        for (const factory of factories)
            this._safe(`widget '${factory.id}'`, () => this._addItem(record, factory));
    }

    _addItem(record, factory) {
        const {bar} = record;
        if (typeof factory.create !== 'function') {
            this.log.warn(`widget '${factory.id}' has no create()`);
            return;
        }

        // The second argument goes beyond the documented contract; factories
        // may use it to register extra menus on this bar (see status file).
        const actor = factory.create(bar.monitorIndex, {menuManager: bar.menuManager, bar});
        if (!(actor instanceof Clutter.Actor)) {
            if (actor)
                this.log.warn(`widget '${factory.id}' did not return a Clutter.Actor`);
            return;
        }

        // A PanelMenu.Button lives inside its own St.Bin container; add that.
        let root = actor;
        if (actor.container instanceof Clutter.Actor && actor.get_parent() === actor.container)
            root = actor.container;
        if (root.get_parent()) {
            // Not ours to destroy: it may be the instance shown on Main.panel.
            this.log.warn(`widget '${factory.id}' returned an actor that already has a parent; skipped`);
            return;
        }

        let box = bar.getBox(factory.box);
        if (!box) {
            this.log.warn(`widget '${factory.id}' has unknown box '${factory.box}'; using 'left'`);
            box = bar.getBox('left');
        }
        box.add_child(root);

        const item = {id: factory.id, actor, root};
        record.items.push(item);
        // The factory's module may destroy its instances itself.
        root.connect('destroy', () => {
            item.actor = null;
            item.root = null;
            const i = record.items.indexOf(item);
            if (i !== -1)
                record.items.splice(i, 1);
        });

        this._addMenu(bar, actor.menu);
        if (actor instanceof PanelMenu.Button) {
            // Handler lives as long as the actor; no disconnect needed.
            actor.connect('menu-set', () =>
                this._safe('menu-set', () => this._addMenu(bar, actor.menu)));
        }
    }

    _addMenu(bar, menu) {
        // Same rule as Main.panel._onMenuSet: every menu with an actor joins the
        // bar's manager, so clicking or hovering between menus works on this bar.
        if (menu?.actor)
            bar.menuManager.addMenu(menu);
    }

    _clearItems(record) {
        const items = record.items;
        record.items = [];
        for (const item of items) {
            if (!item.actor)
                continue;
            // Destroying a PanelMenu.Button also destroys its container and menu;
            // the menu removes itself from the bar's manager.
            this._safe(`destroy widget '${item.id}'`, () => item.actor.destroy());
            if (item.root && item.root !== item.actor)
                this._safe(`destroy widget '${item.id}'`, () => item.root?.destroy());
        }
    }

    // ---- style mirroring ----

    _syncStyleAll() {
        for (const record of this._bars)
            this._syncStyle(record.bar);
    }

    _syncStyle(bar) {
        // Not the appearance classes: they describe the primary monitor (its
        // wallpaper, its window) and this bar has no background layer.
        const classes = (Main.panel.get_style_class_name() ?? '')
            .split(/\s+/).filter(c => c && c !== BAR_CLASS && !c.startsWith('banana-appearance-'));
        classes.push(BAR_CLASS);
        bar.set_style_class_name(classes.join(' '));
        bar.set_style(Main.panel.get_style());
        bar.set_style_pseudo_class(Main.panel.get_style_pseudo_class());
    }

    // ---- dimming ----

    _activeMonitor() {
        const win = this._focusWindow();
        if (win) {
            const index = win.get_monitor();
            if (index >= 0)
                this._lastActiveMonitor = index;
        }
        // With no focused window (desktop), the last active monitor stays active.
        return this._lastActiveMonitor;
    }

    // The three content boxes of a bar. Dimming touches these, never the bar
    // actor itself, whose opacity belongs to appearance / auto-hide.
    _boxesOf(bar) {
        return [bar._leftBox, bar._centerBox, bar._rightBox].filter(b => b);
    }

    _updateDim() {
        if (!this._opacityTargets)
            return;

        const bars = [[Main.panel, Main.layoutManager.primaryIndex]];
        for (const {bar} of this._bars)
            bars.push([bar, bar.monitorIndex]);

        const active = this._activeMonitor();
        // Dim only when there is more than one bar, the active monitor has one,
        // and the overview (which spans all monitors) is closed.
        const dim = this._getBool('dim-inactive-monitor', true) &&
            this._bars.length > 0 &&
            !Main.overview.visible &&
            bars.some(([, index]) => index === active);

        for (const [bar, index] of bars) {
            const target = dim && index !== active ? DIM_OPACITY : FULL_OPACITY;
            for (const box of this._boxesOf(bar))
                this._setOpacity(box, target);
        }
    }

    // Puts Main.panel's boxes back to full opacity, but only the ones this
    // module changed.
    _restorePanelBoxes() {
        for (const box of this._boxesOf(Main.panel)) {
            if (!this._opacityTargets.has(box))
                continue;
            box.remove_transition('opacity');
            box.opacity = FULL_OPACITY;
        }
    }

    _setOpacity(actor, target) {
        const known = this._opacityTargets.get(actor) ?? actor.opacity;
        if (known === target)
            return;
        this._opacityTargets.set(actor, target);
        actor.ease({
            opacity: target,
            duration: DIM_DURATION,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }
}
