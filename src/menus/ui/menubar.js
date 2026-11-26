// One menu bar (app name, app menus, Window, Help, "»" overflow); one for Main.panel
// and one per secondary bar, all fed the same setState(). Menus fill when opened,
// so big menus cost nothing until used and stay current.
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {makeLogger} from '../../shared/log.js';
import {
    appMenuActions, appName, desktopMenuActions, desktopWindowActions,
    goMenuActions, windowMenuActions,
} from './actions.js';
import {
    collectEntries, findHelpIndex, findWindowIndex, fitCount, mnemonicOf, pickMnemonic,
    stripMnemonic, topLevelItems,
} from './logic.js';
import {
    BananaMenuItem, fillActions, fillPopupMenu, fillTopMenu, rebindTopMenu, refreshOnOpen, renderTopMenu,
} from './render.js';
import {HelpSearch} from './search.js';

const log = makeLogger('menu-ui');
// Room the bar leaves free before the center or right content.
const GAP = 12;
// How long the Help search may spend loading lazy submenus.
const SEARCH_LOAD_MS = 800;
const SEARCH_DEPTH = 4;
let barCount = 0;
const sourceIds = new WeakMap();
let sourceCount = 0;

// A button in the bar whose menu is filled each time it opens.
const BarButton = GObject.registerClass(
class BananaBarButton extends PanelMenu.Button {
    _init(text, {bold = false, mnemonic = null} = {}) {
        super._init(0.0, text, false);
        this.add_style_class_name('banana-menu-ui-button');
        if (bold)
            this.add_style_class_name('banana-menu-ui-app-name');
        this._label = new St.Label({
            text,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'banana-menu-ui-label',
        });
        this.add_child(this._label);
        this.label_actor = this._label;
        this.bananaMnemonic = mnemonic ?? (text ? text[0].toLowerCase() : null);
        this.bananaFill = null;   // menu => void
        this.bananaClosed = null; // () => void
        this.menu.actor.add_style_class_name('banana-menu-ui-menu');
        this._addPlaceholder();
        this.menu.connect('open-state-changed', (_m, open) => this._onOpenState(open));
        this.menu.actor.connect('key-press-event', (_a, event) => this._onMenuKey(event));
    }

    get text() {
        return this._label.text;
    }

    _addPlaceholder() {
        const item = new BananaMenuItem({label: '…', styleClass: 'banana-menu-ui-placeholder'});
        item.setSensitive(false);
        this.menu.addMenuItem(item);
    }

    _onOpenState(open) {
        if (!open) {
            try {
                this.bananaClosed?.();
            } catch (e) {
                log.error('menu close handler failed:', e);
            }
            return;
        }
        const event = Clutter.get_current_event();
        const byKeyboard = event?.type() === Clutter.EventType.KEY_PRESS;
        try {
            if (this.bananaRender) {
                // App menus stay drawn between opens; redrawn only after the app's menus
                // changed, then refreshed via aboutToShow.
                this.prerender();
                this.bananaRefresh?.(this.menu);
            } else {
                this.menu.removeAll();
                this.bananaFill?.(this.menu);
            }
        } catch (e) {
            log.error(`filling the "${this.text}" menu failed:`, e);
        }
        if (this.menu.isEmpty())
            this._addPlaceholder();
        if (byKeyboard)
            this.menu.actor.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
    }

    // Draws an app menu if it is out of date (bananaGeneration() changed).
    prerender() {
        if (!this.bananaRender)
            return;
        const generation = this.bananaGeneration?.() ?? 0;
        if (this._renderedGeneration === generation)
            return;
        // Only the ids changed (Firefox renumbers on every update): keep the drawn items.
        const shape = this.bananaShape?.() ?? null;
        if (shape !== null && shape === this._renderedShape && this.bananaRebind?.(this.menu)) {
            this._renderedGeneration = generation;
            return;
        }
        this._renderedGeneration = generation;
        this._renderedShape = shape;
        this.menu.removeAll();
        this.bananaRender(this.menu);
        if (this.menu.isEmpty())
            this._addPlaceholder();
    }

    // Typing a letter in an open menu picks the item with that mnemonic.
    _onMenuKey(event) {
        const state = event.get_state();
        if (state & (Clutter.ModifierType.CONTROL_MASK | Clutter.ModifierType.MOD1_MASK |
            Clutter.ModifierType.SUPER_MASK))
            return Clutter.EVENT_PROPAGATE;
        const focus = global.stage.get_key_focus();
        if (focus instanceof St.Entry || focus?.get_parent?.() instanceof St.Entry)
            return Clutter.EVENT_PROPAGATE;
        // GJS returns the character as a string (older versions a code point).
        const u = event.get_key_unicode();
        const ch = typeof u === 'string' ? u : String.fromCodePoint(u || 0);
        if (!/\p{L}|\p{N}/u.test(ch))
            return Clutter.EVENT_PROPAGATE;
        const items = this.menu._getMenuItems()
            .flatMap(i => (i instanceof PopupMenu.PopupMenuSection ? i._getMenuItems() : [i]))
            .filter(i => i instanceof PopupMenu.PopupBaseMenuItem && i.visible);
        const candidates = items.map(i => ({
            mnemonic: i._bananaMnemonic ?? null,
            label: i.label?.text ?? '',
            sensitive: i.reactive,
        }));
        const current = items.findIndex(i => i === focus || i.contains?.(focus));
        const pick = pickMnemonic(candidates, ch, current);
        if (!pick)
            return Clutter.EVENT_PROPAGATE;
        const item = items[pick.index];
        if (pick.activate) {
            if (item instanceof PopupMenu.PopupSubMenuMenuItem)
                item.setSubmenuShown(true);
            else
                item.activate(event);
        } else {
            item.grab_key_focus();
        }
        return Clutter.EVENT_STOP;
    }
});

export class MenuBar {
    constructor({settings, manager, panel, timers}) {
        this._settings = settings;
        this._manager = manager;
        this._panel = panel;
        this._timers = timers;
        this._buttons = [];   // every button, in bar order
        this._appMenus = [];  // the app's own menus (collapsible)
        this._more = null;
        this._state = {app: null, window: null, source: null, root: []};
        this._signature = null;
        this._widths = new Map();
        this._fit = -1;
        this._destroyed = false;
        this._fitName = `menubar-fit-${++barCount}`;

        this.actor = new St.BoxLayout({
            style_class: 'banana-menu-ui-bar',
            y_expand: true,
            reactive: false,
        });
        this.actor.connect('destroy', () => this._onActorDestroyed());
        this.actor.connect('notify::allocation', () => this._queueFit());
        for (const box of [panel?._centerBox, panel?._rightBox].filter(Boolean))
            this._watchBox(box);
    }

    destroy() {
        if (this._destroyed)
            return;
        this.actor.destroy();
    }

    _onActorDestroyed() {
        this._destroyed = true;
        this._clearButtons();
        for (const [box, id] of this._boxIds ?? []) {
            try {
                box.disconnect(id);
            } catch {}
        }
        this._boxIds = [];
    }

    _watchBox(box) {
        this._boxIds ??= [];
        this._boxIds.push([box, box.connect('notify::allocation', () => this._queueFit())]);
    }

    // ---- state -------------------------------------------------------------

    setState(state) {
        if (this._destroyed)
            return;
        this._state = {...state, root: state.root ?? []};
        const signature = this._signatureOf(this._state);
        if (signature === this._signature) {
            this._syncLabels();
            this._queuePrerender();
            return;
        }
        this._signature = signature;
        this._rebuild();
        this._queuePrerender();
    }

    _signatureOf(state) {
        // Labels, not ids: some apps (Firefox) renumber items on every update.
        const menus = topLevelItems(state.root).map(i => i.label).join('\u0002');
        return [
            state.window ? 'w' : 'd',
            appName(state.app, state.window),
            menus,
            this._settings.get_boolean('show-window-menu'),
            this._settings.get_boolean('show-help-search'),
            this._settings.get_boolean('show-app-name-bold'),
        ].join('\u0003');
    }

    // The app name can change without a rebuild (a window title fallback).
    _syncLabels() {
        const first = this._buttons[0];
        if (first && this._state.window)
            first._label.text = appName(this._state.app, this._state.window);
    }

    isMenuOpen() {
        return this._buttons.some(b => b.menu.isOpen) || !!this._more?.menu.isOpen;
    }

    // ---- building ----------------------------------------------------------

    _clearButtons() {
        for (const b of [...this._buttons, this._more].filter(Boolean)) {
            try {
                this._manager.removeMenu(b.menu);
                b.destroy();
            } catch {}
        }
        this._buttons = [];
        this._appMenus = [];
        this._more = null;
        this._widths.clear();
        this._fit = -1;
    }

    _add(button) {
        this.actor.add_child(button.container);
        this._manager.addMenu(button.menu);
        this._buttons.push(button);
        return button;
    }

    _rebuild() {
        this._clearButtons();
        const state = this._state;
        const desktop = !state.window;
        const bold = this._settings.get_boolean('show-app-name-bold');

        // 1. The app menu (bold app name), or Desktop.
        const appButton = this._add(new BarButton(
            desktop ? _('Desktop') : appName(state.app, state.window), {bold}));
        appButton.bananaFill = menu => this._fillAppMenu(menu);

        // 2. The app's own menus; Help is kept for the end.
        const tops = desktop ? [] : topLevelItems(state.root);
        this._labels = new Map(tops.map(i => [i.id, i.label]));
        const helpIndex = findHelpIndex(tops);
        const helpItem = helpIndex >= 0 ? tops[helpIndex] : null;
        // The app's own Window menu gets the built-in actions instead of a second Window menu.
        const windowIndex = findWindowIndex(tops);
        const windowItem = windowIndex >= 0 && windowIndex !== helpIndex ? tops[windowIndex] : null;
        if (desktop) {
            const go = this._add(new BarButton(_('Go')));
            go.bananaFill = menu => fillActions(menu, goMenuActions());
        }
        tops.forEach((item, index) => {
            if (index === helpIndex || index === windowIndex)
                return;
            const button = this._add(new BarButton(stripMnemonic(item.label), {mnemonic: mnemonicOf(item.label)}));
            button.bananaRender = menu => this._renderSourceMenu(menu, item.id);
            button.bananaRefresh = menu => this._refreshSourceMenu(menu, item.id);
            button.bananaGeneration = () => this._itemSignature(item.id);
            button.bananaShape = () => this._itemSignature(item.id, false);
            button.bananaRebind = menu => this._rebindSourceMenu(menu, item.id);
            button.bananaClosed = () => this._closed(item.id);
            this._appMenus.push(button);
        });

        // 3. Window.
        if (windowItem || this._settings.get_boolean('show-window-menu')) {
            const win = this._add(new BarButton(windowItem ? stripMnemonic(windowItem.label) : _('Window'),
                {mnemonic: windowItem ? mnemonicOf(windowItem.label) : 'w'}));
            win.bananaFill = menu => this._fillWindowMenu(menu, windowItem?.id ?? null);
            if (windowItem)
                win.bananaClosed = () => this._closed(windowItem.id);
        }

        // 4. Help: the app's Help menu with the search on top, or the search alone.
        const withSearch = this._settings.get_boolean('show-help-search');
        if (helpItem || withSearch) {
            const help = this._add(new BarButton(helpItem ? stripMnemonic(helpItem.label) : _('Help'),
                {mnemonic: helpItem ? mnemonicOf(helpItem.label) : 'h'}));
            help.bananaFill = menu => this._fillHelpMenu(menu, withSearch, helpItem?.id ?? null);
            help.bananaClosed = () => {
                this._search = null;
                if (helpItem)
                    this._closed(helpItem.id);
            };
            this._help = help;
        } else {
            this._help = null;
        }

        // 5. "»" for app menus that do not fit.
        this._more = new BarButton('»');
        this._more.add_style_class_name('banana-menu-ui-more');
        this._more.bananaFill = menu => this._fillMoreMenu(menu);
        const moreIndex = this.actor.get_children().indexOf(
            (this._appMenus.at(-1) ?? appButton).container) + 1;
        this.actor.insert_child_at_index(this._more.container, moreIndex);
        this._manager.addMenu(this._more.menu);
        this._more.container.hide();

        this._queueFit();
    }

    // By id, else by the label it had when the bar was built (Firefox
    // renumbers its items on every update).
    _itemById(id) {
        const tops = topLevelItems(this._state.root);
        const byId = tops.find(i => i.id === id);
        if (byId)
            return byId;
        const label = this._labels?.get(id);
        return label === undefined ? null : tops.find(i => i.label === label) ?? null;
    }

    _closed(id) {
        const item = this._itemById(id);
        try {
            if (item)
                this._state.source?.aboutToHide?.(item);
        } catch (e) {
            log.error('aboutToHide failed:', e);
        }
    }

    _renderSourceMenu(menu, id) {
        const item = this._itemById(id);
        if (!item || !this._state.source)
            return;
        renderTopMenu(menu, this._state.source, item);
    }

    _refreshSourceMenu(menu, id) {
        const item = this._itemById(id);
        if (item && this._state.source)
            refreshOnOpen(menu, this._state.source, item, 1);
    }

    // A drawn menu showing the same items, pointed at their current ids.
    _rebindSourceMenu(menu, id) {
        const item = this._itemById(id);
        if (!item)
            return false;
        try {
            return rebindTopMenu(menu, item);
        } catch (e) {
            log.error('updating a drawn menu failed:', e);
            return false;
        }
    }

    // Redraw only when this changes (LibreOffice reports "changed" on every open).
    // `withIds` false: what the menu shows, for rebinding instead of redrawing.
    _itemSignature(id, withIds = true) {
        const item = this._itemById(id);
        if (!item)
            return '';
        const walk = (it, depth) => {
            // Ids too: clicks go to the id drawn, and Firefox renumbers.
            let out = `${withIds ? it.id : ''}|${it.type}|${it.label}|${it.enabled !== false}|${it.visible !== false}|${it.toggle ?? ''}|${it.toggled ? 1 : 0}|${it.accel ?? ''}`;
            if (depth < 3 && it.children?.length)
                out += `[${it.children.map(c => walk(c, depth + 1)).join(';')}]`;
            return out;
        };
        try {
            // Drawn items call the source they were drawn for: a new source means a redraw.
            const source = this._state.source;
            let sid = 0;
            if (source) {
                if (!sourceIds.has(source))
                    sourceIds.set(source, ++sourceCount);
                sid = sourceIds.get(source);
            }
            return `${sid}|${walk(item, 0)}`;
        } catch {
            return String(Math.random());
        }
    }

    // Draws app menus ahead, one per idle, so hovering between menus is instant.
    _queuePrerender() {
        if (this._destroyed)
            return;
        this._timers.coalesce(`${this._fitName}-prerender`, () => {
            // Only never-drawn menus; stale ones redraw on open, so apps that change menus
            // often (LibreOffice) don't cause constant redraws.
            const next = this._appMenus.find(b =>
                !b.menu.isOpen && b._renderedGeneration === undefined);
            if (!next || this._destroyed)
                return;
            try {
                next.prerender();
            } catch (e) {
                log.error('drawing a menu ahead of time failed:', e);
            }
            this._queuePrerender();
        });
    }

    _fillAppMenu(menu) {
        const state = this._state;
        if (!state.window) {
            fillActions(menu, desktopMenuActions());
            return;
        }
        // A GTK 3 app menu (About, Preferences, Quit…) goes first.
        let appItems = null;
        try {
            appItems = state.source?.getAppMenu?.() ?? null;
        } catch (e) {
            log.error('reading the app menu failed:', e);
        }
        if (appItems?.length) {
            fillPopupMenu(menu, state.source, appItems);
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        }
        fillActions(menu, appMenuActions(state));
    }

    // Built-in window actions, then the app's own Window menu if any.
    _fillWindowMenu(menu, appWindowId) {
        if (this._settings.get_boolean('show-window-menu') || !appWindowId) {
            fillActions(menu, this._state.window
                ? windowMenuActions(this._state, {windowList: !appWindowId})
                : desktopWindowActions());
        }
        const own = appWindowId ? this._itemById(appWindowId) : null;
        if (own && this._state.source) {
            if (!menu.isEmpty())
                menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            const section = new PopupMenu.PopupMenuSection();
            menu.addMenuItem(section);
            fillTopMenu(section, this._state.source, own);
        }
    }

    _fillHelpMenu(menu, withSearch, helpId) {
        if (withSearch) {
            this._search = new HelpSearch(this._timers, () => this._searchEntries());
            menu.addMenuItem(this._search.section);
        }
        const help = helpId ? this._itemById(helpId) : null;
        if (help && this._state.source) {
            if (withSearch)
                menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            const section = new PopupMenu.PopupMenuSection();
            menu.addMenuItem(section);
            fillTopMenu(section, this._state.source, help);
        }
        if (withSearch) {
            // Focus the entry once the menu has taken the keyboard grab.
            this._timers.coalesce('focus-search', () => this._search?.focusEntry());
        }
    }

    _fillMoreMenu(menu) {
        const hidden = this._appMenus.filter(b => !b.container.visible);
        const source = this._state.source;
        if (!source)
            return;
        const items = hidden
            .map(b => topLevelItems(this._state.root).find(i => stripMnemonic(i.label) === b.text))
            .filter(Boolean);
        fillPopupMenu(menu, source, items);
    }

    // Every searchable item: the app's menus plus the App and Window menus.
    async _searchEntries() {
        const state = this._state;
        const out = [];
        const name = appName(state.app, state.window);
        const builtIn = [
            [state.window ? name : _('Desktop'), state.window ? appMenuActions(state) : desktopMenuActions()],
            [_('Window'), state.window ? windowMenuActions(state) : desktopWindowActions()],
        ];
        for (const [menuName, actions] of builtIn) {
            for (const a of actions) {
                if (a.separator || a.searchable === false)
                    continue;
                out.push({path: [menuName, a.label], enabled: a.sensitive !== false,
                    accel: a.accel ?? null, run: a.run});
            }
        }
        const source = state.source;
        if (source) {
            const deadline = Date.now() + SEARCH_LOAD_MS;
            const found = await collectEntries(topLevelItems(state.root), {
                load: item => this._timers.race(source.aboutToShow(item), SEARCH_LOAD_MS, false),
                maxDepth: SEARCH_DEPTH,
                deadline,
                isCancelled: () => this._destroyed || source !== this._state.source,
            });
            for (const entry of found) {
                out.push({path: entry.path, enabled: entry.enabled, accel: entry.accel,
                    run: () => source.activate(entry.item)});
            }
        }
        return out;
    }

    // ---- overflow ----------------------------------------------------------

    _queueFit() {
        if (this._destroyed)
            return;
        this._timers.coalesce(this._fitName, () => this._doFit());
    }

    _doFit() {
        if (this._destroyed || !this.actor.get_stage() || !this._appMenus.length)
            return;
        if (!this._settings.get_boolean('collapse-menus-on-overflow')) {
            this._applyFit(this._appMenus.length);
            return;
        }
        const limit = this._limitX();
        if (limit === null)
            return;
        const [x] = this.actor.get_transformed_position();
        const fixed = this._buttons
            .filter(b => !this._appMenus.includes(b))
            .reduce((sum, b) => sum + this._widthOf(b), 0);
        const available = limit - x - fixed - GAP;
        const widths = this._appMenus.map(b => this._widthOf(b));
        this._applyFit(fitCount(widths, available, this._widthOf(this._more)));
    }

    // Left edge of the next content: the center box, or the right box if it's empty.
    _limitX() {
        const center = this._panel?._centerBox;
        const right = this._panel?._rightBox;
        const edges = [];
        if (center && center.get_children().some(c => c.visible && c.width > 0)) {
            const [cx] = center.get_transformed_position();
            const first = center.get_children().find(c => c.visible && c.width > 0);
            edges.push(cx + (first ? first.x : 0));
        }
        if (right) {
            const [rx] = right.get_transformed_position();
            const first = right.get_children().find(c => c.visible && c.width > 0);
            edges.push(rx + (first ? first.x : right.width));
        }
        // GNOME gives the left box at most half of what the center leaves.
        if (this._panel && center) {
            const [px] = this._panel.get_transformed_position();
            const [, centerWidth] = center.get_preferred_width(-1);
            edges.push(px + Math.floor((this._panel.width - centerWidth) / 2));
        }
        return edges.length ? Math.min(...edges) : null;
    }

    _widthOf(button) {
        if (!button)
            return 0;
        if (!this._widths.has(button)) {
            const [, natural] = button.container.get_preferred_width(-1);
            if (natural > 0)
                this._widths.set(button, natural);
            return natural;
        }
        return this._widths.get(button);
    }

    _applyFit(n) {
        if (n === this._fit)
            return;
        this._fit = n;
        this._appMenus.forEach((b, i) => {
            if (i < n)
                b.container.show();
            else
                b.container.hide();
        });
        this._more.container.visible = n < this._appMenus.length;
    }

    // ---- keyboard ----------------------------------------------------------

    openFirst() {
        const first = this._buttons[0];
        if (!first)
            return;
        first.grab_key_focus();
        first.menu.open();
    }

    focusFirst() {
        this._buttons[0]?.grab_key_focus();
    }

    openSearch() {
        if (!this._help)
            return false;
        this._help.grab_key_focus();
        this._help.menu.open();
        return true;
    }
}
