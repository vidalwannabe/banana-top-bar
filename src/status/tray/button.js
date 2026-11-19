import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {PANEL_ICON_SIZE, choosePixmap, pixmapToIcon, scaleFactor} from './icon.js';
import {fileIsMonochrome, pixmapIsMonochrome, setMonochrome} from './mono.js';

const TOOLTIP_DELAY = 600; // ms
const FIRST_LAYOUT_WAIT_MS = 800;

// Resolves on the source's next 'changed' or after `ms`.
function waitForChange(source, ms) {
    return new Promise(resolve => {
        let done = false;
        let timer = 0;
        const finish = () => {
            if (done)
                return;
            done = true;
            source.disconnect(handler);
            if (timer)
                GLib.source_remove(timer);
            resolve();
        };
        const handler = source.connect('changed', finish);
        timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            timer = 0;
            finish();
            return GLib.SOURCE_REMOVE;
        });
    });
}

// The menu classes come from the menu backend and UI modules, built on other
// branches. Until they are merged the tray falls back to an "Activate" item.
let menuApi = null;
function loadMenuApi() {
    menuApi ??= Promise.all([
        import('../../menus/backend/dbusmenu.js'),
        import('../../menus/ui/render.js'),
    ]).then(([backend, ui]) => {
        if (typeof backend.DBusMenuSource !== 'function' || typeof ui.fillPopupMenu !== 'function')
            return null;
        return {DBusMenuSource: backend.DBusMenuSource, fillPopupMenu: ui.fillPopupMenu};
    }).catch(() => null);
    return menuApi;
}

// One app status icon in the bar, for a StatusNotifierItem (`item`).
export const TrayButton = GObject.registerClass(
class BananaTrayButton extends PanelMenu.Button {
    _init(item, iconResolver, log) {
        super._init(0.5, item.props.title || item.props.id, false);
        this._item = item;
        this._iconResolver = iconResolver;
        this._log = log;
        this._source = null;
        this._sourceKey = null;
        this._sourceChangedId = 0;
        this._tooltip = null;
        this._tooltipId = 0;
        this._scrollAccum = [0, 0];
        this._menuRequest = 0;

        this.add_style_class_name('banana-status-tray-item');
        this._icon = new St.Icon({
            style_class: 'system-status-icon banana-status-tray-icon',
            fallback_icon_name: 'image-missing',
        });
        this.add_child(this._icon);

        this.menu.actor.add_style_class_name('banana-status-tray-menu');
        this.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._hideTooltip();
        });

        this._itemChangedId = item.connect('changed', () => this._safeSync());
        this.connect('notify::hover', () => this._onHover());
        this._scaleId = St.ThemeContext.get_for_stage(global.stage)
            .connect('notify::scale-factor', () => this._safeSync());
        this.connect('destroy', () => this._onButtonDestroy());

        this._safeSync();
    }

    // Used by the order module for the "Hide <name>" item.
    get bananaTitle() {
        const p = this._item.props;
        return p.title || p.tooltipTitle || p.id;
    }

    _safeSync() {
        try {
            this._sync();
        } catch (e) {
            this._log.error('updating status icon failed:', e);
        }
    }

    // One-color icons take the bar's text color (see mono.js). Files are
    // read asynchronously; only the newest answer counts.
    _syncMonochrome(gicon, pixmaps, size) {
        const request = this._monoRequest = (this._monoRequest ?? 0) + 1;
        let check;
        if (gicon instanceof Gio.FileIcon && gicon.get_file().get_path())
            check = fileIsMonochrome(gicon.get_file().get_path());
        else if (gicon instanceof St.ImageContent)
            check = Promise.resolve(pixmapIsMonochrome(choosePixmap(pixmaps, size)));
        else
            check = Promise.resolve(false);
        check.then(mono => {
            if (request === this._monoRequest && this._icon)
                setMonochrome(this._icon, mono);
        }).catch(() => {});
    }

    _sync() {
        const p = this._item.props;
        const attention = p.status === 'NeedsAttention';
        const size = PANEL_ICON_SIZE * scaleFactor();
        // Rebuild the icon only when something it is made of changed (any
        // property change used to rebuild textures and rescan pixels).
        const pixmap = attention ? p.attentionIconPixmap : p.iconPixmap;
        const iconKey = [attention, p.iconName, p.attentionIconName, p.iconThemePath, size].join('|');
        const samePixmap = this._lastPixmap === pixmap ||
            (this._lastPixmap && pixmap && this._lastPixmap.equal(pixmap));
        if (iconKey !== this._lastIconKey || !samePixmap) {
            this._lastIconKey = iconKey;
            this._lastPixmap = pixmap;
            let gicon = null;
            if (attention) {
                gicon = this._iconResolver.resolve(p.attentionIconName, p.iconThemePath, size) ??
                    pixmapToIcon(p.attentionIconPixmap, size);
            }
            gicon ??= this._iconResolver.resolve(p.iconName, p.iconThemePath, size) ??
                pixmapToIcon(p.iconPixmap, size);
            if (!gicon && p.iconName)
                gicon = new Gio.ThemedIcon({name: p.iconName});
            if (!gicon || !this._icon.gicon || !gicon.equal(this._icon.gicon)) {
                this._icon.gicon = gicon;
                this._syncMonochrome(gicon, pixmap, size);
            }
        }

        this.visible = p.status !== 'Passive';
        this.accessible_name = this.bananaTitle || '';

        if (this._tooltip)
            this._tooltip.text = this._tooltipText();

        // Menu path changed: drop the old source and fetch the new menu now.
        const key = p.menu ? `${this._item.uniqueName}${p.menu}` : null;
        if (key !== this._sourceKey)
            this._dropSource();
        this._prefetchMenu();
    }

    // ---- input -----------------------------------------------------------

    vfunc_event(event) {
        try {
            switch (event.type()) {
            case Clutter.EventType.BUTTON_PRESS:
                this._hideTooltip();
                return this._onButtonPress(event);
            case Clutter.EventType.TOUCH_BEGIN:
                this._hideTooltip();
                this._primaryAction(event);
                return Clutter.EVENT_STOP;
            case Clutter.EventType.SCROLL:
                return this._onScroll(event);
            case Clutter.EventType.KEY_PRESS: {
                const sym = event.get_key_symbol();
                if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter ||
                    sym === Clutter.KEY_space) {
                    this._openMenu();
                    return Clutter.EVENT_STOP;
                }
                break;
            }
            }
        } catch (e) {
            this._log.error('status icon event failed:', e);
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _coords(event) {
        const [x, y] = event.get_coords();
        return [Math.round(x), Math.round(y)];
    }

    _onButtonPress(event) {
        const button = event.get_button();
        if (button === Clutter.BUTTON_PRIMARY)
            this._primaryAction(event);
        else if (button === Clutter.BUTTON_MIDDLE)
            this._item.secondaryActivate(...this._coords(event));
        else if (button === Clutter.BUTTON_SECONDARY)
            this._secondaryAction(event);
        return Clutter.EVENT_STOP;
    }

    _primaryAction(event) {
        if (this.menu.isOpen) {
            this.menu.close();
            return;
        }
        const p = this._item.props;
        // Like macOS (and most trays): a click opens the item's menu when it
        // has one; Activate is for items without a menu.
        if (p.itemIsMenu || p.menu || !this._item.hasActivate) {
            this._openMenu();
            return;
        }
        this._item.activate(...this._coords(event)).then(ok => {
            if (!ok && !this._item.hasActivate)
                this._openMenu();
        }).catch(e => this._log.error(e));
    }

    _secondaryAction(event) {
        if (this.menu.isOpen) {
            this.menu.close();
            return;
        }
        if (this._item.props.menu)
            this._openMenu();
        else
            this._item.contextMenu(...this._coords(event));
    }

    _onScroll(event) {
        const direction = event.get_scroll_direction();
        const send = (delta, orientation) => this._item.scroll(delta, orientation);
        // libappindicator: positive delta is up / right.
        switch (direction) {
        case Clutter.ScrollDirection.UP: send(1, 'vertical'); break;
        case Clutter.ScrollDirection.DOWN: send(-1, 'vertical'); break;
        case Clutter.ScrollDirection.LEFT: send(-1, 'horizontal'); break;
        case Clutter.ScrollDirection.RIGHT: send(1, 'horizontal'); break;
        case Clutter.ScrollDirection.SMOOTH: {
            if (event.is_pointer_emulated?.())
                break;
            const [dx, dy] = event.get_scroll_delta();
            this._scrollAccum[0] += dx;
            this._scrollAccum[1] += dy;
            for (const [i, orientation, sign] of [[0, 'horizontal', 1], [1, 'vertical', -1]]) {
                const steps = Math.trunc(this._scrollAccum[i]);
                if (steps !== 0) {
                    this._scrollAccum[i] -= steps;
                    send(sign * steps, orientation);
                }
            }
            break;
        }
        }
        return Clutter.EVENT_STOP;
    }

    // ---- menu ------------------------------------------------------------

    async _openMenu() {
        const request = ++this._menuRequest;
        const api = await loadMenuApi();
        if (request !== this._menuRequest || !this._item || this.menu.isOpen)
            return;
        // The first layout may still be on its way: wait briefly for it
        // instead of opening an empty or "Activate"-only menu.
        const source = this._ensureSource(api);
        if (source && source.getRoot().length === 0) {
            await waitForChange(source, FIRST_LAYOUT_WAIT_MS);
            if (request !== this._menuRequest || !this._item || this.menu.isOpen)
                return;
        }
        try {
            this._fillMenu(api);
        } catch (e) {
            this._log.error('building status menu failed:', e);
            this._fillFallback();
        }
        if (this.menu.numMenuItems === 0)
            return;
        this.menu.open();
    }

    // Creates the item's menu source once its Menu path is known, so the
    // layout is fetched before the first click.
    _ensureSource(api) {
        const p = this._item?.props;
        if (!api || !p?.menu)
            return null;
        const key = `${this._item.uniqueName}${p.menu}`;
        if (this._source && this._sourceKey === key)
            return this._source;
        this._dropSource();
        this._source = new api.DBusMenuSource(this._item.uniqueName, p.menu);
        this._sourceKey = key;
        this._sourceChangedId = this._source.connect('changed', () => {
            if (this.menu.isOpen)
                this._refill(api);
        });
        return this._source;
    }

    _prefetchMenu() {
        if (!this._item?.props.menu || this._sourceKey === `${this._item.uniqueName}${this._item.props.menu}`)
            return;
        loadMenuApi().then(api => {
            if (this._item)
                this._ensureSource(api);
        }).catch(() => {});
    }

    _fillMenu(api) {
        const p = this._item.props;
        if (!api || !p.menu) {
            this._fillFallback();
            return;
        }
        this._ensureSource(api);
        this.menu.removeAll();
        const items = this._source.getRoot();
        if (items.length === 0)
            this._fillFallback();
        else
            api.fillPopupMenu(this.menu, this._source, items);
    }

    _refill(api) {
        try {
            this._fillMenu(api);
        } catch (e) {
            this._log.error('updating status menu failed:', e);
        }
    }

    _fillFallback() {
        this.menu.removeAll();
        if (!this._item.hasActivate)
            return;
        this.menu.addAction(_('Activate'), () => {
            const [x, y] = this.get_transformed_position();
            this._item.activate(Math.round(x), Math.round(y));
        });
    }

    _dropSource() {
        if (this._source) {
            try {
                if (this._sourceChangedId)
                    this._source.disconnect(this._sourceChangedId);
                this._source.destroy();
            } catch (e) {
                this._log.error(e);
            }
        }
        this._source = null;
        this._sourceKey = null;
        this._sourceChangedId = 0;
    }

    // ---- tooltip ---------------------------------------------------------

    _tooltipText() {
        const p = this._item.props;
        const title = p.tooltipTitle || p.title || p.id;
        return p.tooltipText ? `${title}\n${p.tooltipText}` : title;
    }

    _onHover() {
        if (!this.hover) {
            this._hideTooltip();
            return;
        }
        if (this._tooltipId || this.menu.isOpen)
            return;
        this._tooltipId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TOOLTIP_DELAY, () => {
            this._tooltipId = 0;
            try {
                this._showTooltip();
            } catch (e) {
                this._log.error(e);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _showTooltip() {
        const text = this._tooltipText();
        if (!text || !this.hover || this.menu.isOpen || !this.mapped)
            return;
        if (!this._tooltip) {
            this._tooltip = new St.Label({style_class: 'dash-label banana-status-tray-tooltip'});
            Main.uiGroup.add_child(this._tooltip);
        }
        this._tooltip.text = text;
        this._tooltip.show();
        const [x, y] = this.get_transformed_position();
        const [w, h] = this.get_transformed_size();
        const [tw] = this._tooltip.get_preferred_width(-1);
        const monitor = Main.layoutManager.findMonitorForActor(this) ?? Main.layoutManager.primaryMonitor;
        const left = Math.max(monitor.x, Math.min(x + (w - tw) / 2, monitor.x + monitor.width - tw));
        this._tooltip.set_position(Math.round(left), Math.round(y + h + 4));
    }

    _hideTooltip() {
        if (this._tooltipId) {
            GLib.source_remove(this._tooltipId);
            this._tooltipId = 0;
        }
        this._tooltip?.hide();
    }

    _onButtonDestroy() {
        this._menuRequest++;
        this._hideTooltip();
        this._tooltip?.destroy();
        this._tooltip = null;
        this._dropSource();
        if (this._itemChangedId)
            this._item.disconnect(this._itemChangedId);
        this._itemChangedId = 0;
        if (this._scaleId)
            St.ThemeContext.get_for_stage(global.stage).disconnect(this._scaleId);
        this._scaleId = 0;
        this._item = null;
    }
});
