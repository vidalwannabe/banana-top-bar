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

// Mirrored to secondary bars, so theme and appearance styles show on every monitor.
const MIRRORED_PROPS = ['style-class', 'style', 'pseudo-class'];

// Bars on secondary monitors (filled from services.panelExtras), and dimmed bar
// contents on monitors without the focused window.
// factory.create(monitorIndex, {menuManager, bar}): a factory holding several
// PanelMenu.Buttons adds each .menu to menuManager; a lone Button's menu is added here.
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
        // addChrome() can't pick the monitor before allocation: set initial visibility here.
        bar.visible = !(global.window_group.visible && monitor.inFullscreen);

        // Lets Ctrl+Alt+Tab focus this bar; the group goes away with the bar.
        Main.ctrlAltTabManager.addGroup(bar, _('Top Bar'), 'shell-focus-top-bar-symbolic',
            {sortGroup: CtrlAltTab.SortGroup.TOP});

        this._populate(record);
        // Appearance styles it like Main.panel.
        this.services?.bars?.add(bar, {monitorIndex: monitor.index, menuManager: bar.menuManager});
    }

    _destroyBars() {
        for (const record of this._bars ?? []) {
            this._safe('destroy bar', () => {
                this.services?.bars?.remove(record.bar);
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

        // Beyond the documented contract: lets factories add menus to this bar.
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
        // Like Main.panel._onMenuSet: menus join the bar's manager for hover switching.
        if (menu?.actor)
            bar.menuManager.addMenu(menu);
    }

    _clearItems(record) {
        const items = record.items;
        record.items = [];
        for (const item of items) {
            if (!item.actor)
                continue;
            // Also destroys its container and menu, which leaves the bar's manager.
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
        // Appearance classes describe one monitor: the bar keeps its own.
        const isAppearance = c => c.startsWith('banana-appearance-');
        const split = s => (s ?? '').split(/\s+/).filter(c => c);
        const classes = split(Main.panel.get_style_class_name())
            .filter(c => c !== BAR_CLASS && !isAppearance(c));
        classes.push(BAR_CLASS, ...split(bar.get_style_class_name()).filter(isAppearance));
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

    // Dim the content boxes, never the bar (its opacity belongs to appearance/auto-hide).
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
        // Dim only with several bars, an active monitor with a bar, and no overview.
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

    // Restores only the Main.panel boxes this module dimmed.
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
