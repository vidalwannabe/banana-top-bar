import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import St from 'gi://St';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {getPointerWatcher} from 'resource:///org/gnome/shell/ui/pointerWatcher.js';
import {BananaModule} from '../shared/module.js';
import {Timers, readSetting} from './util.js';

// Auto-hide for the primary bar (modes: never, fullscreen, desktop, always).
// Edits panelBox's LayoutManager chrome data in place (no trackFullscreen, no
// struts in `always`, no input while hidden) and restores it on disable.

const SLIDE_MS = 200;
const WATCH_MS = 100;
// Pointer slack below the bar before hiding starts.
const LEAVE_MARGIN = 8;

export class AutohideModule extends BananaModule {
    enable() {
        this._timers = new Timers();
        this._injections = new InjectionManager();
        this._layout = Main.layoutManager;
        this._panelBox = this._layout.panelBox;
        this._mode = 'never';
        this._hidden = false;
        this._revealed = false;
        this._watch = null;
        this._strip = null;
        this._saved = null;
        this._overviewLayout = null;
        this._unredirectOff = false;

        for (const key of ['autohide-mode', 'reveal-delay', 'hide-delay'])
            this.onSetting(key, () => this._syncMode());
        this.connections.connect(Main.overview, 'showing', () => this._queueSync());
        this.connections.connect(Main.overview, 'hidden', () => this._queueSync());
        this.connections.connect(Main.sessionMode, 'updated', () => this._queueSync());
        this.connections.connect(global.display, 'in-fullscreen-changed', () => this._queueSync());
        this.connections.connect(global.display, 'restacked', () => this._queueSync());
        this.connections.connect(global.window_manager, 'switch-workspace', () => this._queueSync());
        this.connections.connect(this._layout, 'monitors-changed', () => this._onMonitorsChanged());
        this.connections.connect(global.stage, 'notify::key-focus', () => this._onKeyFocus());
        this.connections.connect(this.services.focus, 'changed', () => this._queueSync());
        // On shutdown the Shell destroys the bar while we are still enabled.
        this.connections.connect(Main.panel, 'destroy', () => {
            this._panelGone = true;
            this._timers?.clear();
            this._stopWatch();
        });

        this._syncMode();
    }

    disable() {
        super.disable();
        this._timers.clear();
        this._stopWatch();
        this._deactivate();
        this._injections.clear();
        this._injections = null;
        this._timers = null;
    }

    // ---- mode ------------------------------------------------------------

    _syncMode() {
        const mode = readSetting(this.settings, 'autohide-mode', 'enum', 'fullscreen');
        if (mode === this._mode && mode !== 'never') {
            this._sync();
            return;
        }
        this._deactivate();
        this._mode = mode;
        if (mode !== 'never')
            this._activate();
    }

    _activate() {
        const data = this._chromeData();
        if (!data) {
            this.log.warn('panelBox is not tracked as chrome; auto-hide is off');
            this._mode = 'never';
            return;
        }
        this._saved = {
            trackFullscreen: data.trackFullscreen,
            affectsStruts: data.affectsStruts,
            affectsInputRegion: data.affectsInputRegion,
            clip: this._panelBox.clip_to_allocation,
        };
        data.trackFullscreen = false;
        data.affectsStruts = this._mode !== 'always' && this._saved.affectsStruts;
        this._panelBox.clip_to_allocation = true;
        // The Shell may have hidden the box for a full-screen window.
        this._panelBox.visible = true;

        this._strip = new St.Widget({
            name: 'bananaAutohideEdge',
            reactive: true,
            visible: false,
        });
        this.connections.connect(this._strip, 'enter-event', () => {
            this._timers.add('reveal', readSetting(this.settings, 'reveal-delay', 'i', 150),
                () => this._reveal());
            return Clutter.EVENT_PROPAGATE;
        });
        this.connections.connect(this._strip, 'leave-event', () => {
            this._timers.remove('reveal');
            return Clutter.EVENT_PROPAGATE;
        });
        this._layout.addTopChrome(this._strip, {affectsInputRegion: true});
        this._placeStrip();

        if (this._mode === 'always')
            this._patchOverview();

        this._layout._queueUpdateRegions();
        this._sync(false);
    }

    _deactivate() {
        this._timers?.clear();
        this._stopWatch();
        if (this._overviewLayout) {
            this._injections?.clear();
            this._refreshOverview();
            this._overviewLayout = null;
        }
        if (this._strip) {
            this.connections.disconnectObject(this._strip);
            this._strip.destroy();
            this._strip = null;
        }
        if (!this._panelGone) {
            Main.panel.remove_transition('translation-y');
            Main.panel.translation_y = 0;
        }
        this._hidden = false;
        this._revealed = false;
        if (this._unredirectOff) {
            this._unredirectOff = false;
            global.compositor.enable_unredirect();
        }
        if (this._saved) {
            const data = this._chromeData();
            if (data) {
                data.trackFullscreen = this._saved.trackFullscreen;
                data.affectsStruts = this._saved.affectsStruts;
                data.affectsInputRegion = this._saved.affectsInputRegion;
            }
            this._panelBox.clip_to_allocation = this._saved.clip;
            this._saved = null;
            // Let the Shell hide the box again if a window is full screen.
            this._layout._updateVisibility();
            this._layout._queueUpdateRegions();
        }
        this._mode = 'never';
    }

    // LayoutManager's private record for panelBox (GNOME 48).
    _chromeData() {
        const index = this._layout._findActor?.(this._panelBox) ?? -1;
        return index >= 0 ? this._layout._trackedActors[index] : null;
    }

    _onMonitorsChanged() {
        this._placeStrip();
        this._queueSync();
    }

    _placeStrip() {
        const monitor = this._layout.primaryMonitor;
        if (!this._strip || !monitor)
            return;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this._strip.set_position(monitor.x, monitor.y);
        this._strip.set_size(monitor.width, Math.max(1, scale));
    }

    // ---- deciding --------------------------------------------------------

    _queueSync() {
        if (this._mode !== 'never' && !this._panelGone)
            this._timers.idle('sync', () => this._sync());
    }

    _modeWantsHidden() {
        const monitor = this._layout.primaryMonitor;
        // Never draw over a full-screen window unless revealed.
        if (monitor?.inFullscreen)
            return true;
        switch (this._mode) {
        case 'always':
            return true;
        case 'fullscreen':
            return Boolean(monitor?.inFullscreen);
        case 'desktop':
            return !this._hasWindowOnPrimary();
        default:
            return false;
        }
    }

    _hasWindowOnPrimary() {
        const primary = this._layout.primaryIndex;
        const workspace = global.workspace_manager.get_active_workspace();
        return global.display.get_tab_list(Meta.TabList.NORMAL_ALL, workspace).some(w =>
            !w.minimized && w.get_monitor() === primary && w.showing_on_its_workspace?.() !== false);
    }

    _mustShow() {
        if (Main.overview.visible || Main.overview.animationInProgress)
            return true;
        if (Main.sessionMode.isLocked || Main.sessionMode.isGreeter || !Main.sessionMode.hasWindows)
            return true;
        // Includes menus with their own manager (status area's Alt + right click menu).
        if (Main.panel.menuManager.activeMenu || Main.modalCount > 0)
            return true;
        return this._focusInBar();
    }

    _focusInBar() {
        const focus = global.stage.get_key_focus();
        return Boolean(focus && (focus === Main.panel || Main.panel.contains(focus)));
    }

    _sync(animate = true) {
        if (this._mode === 'never' || this._panelGone)
            return;
        if (this._mustShow()) {
            // A keyboard-opened menu is placed against the shown bar: show it at once.
            this._show(animate && !Main.panel.menuManager.activeMenu && !this._focusInBar());
            return;
        }
        if (!this._modeWantsHidden()) {
            this._show(animate);
            return;
        }
        if (this._revealed)
            return; // the pointer watcher decides when to hide
        this._hide(animate);
    }

    _onKeyFocus() {
        if (this._mode === 'never')
            return;
        if (this._focusInBar() || Main.panel.menuManager.activeMenu)
            this._sync(false);
        else
            this._queueSync();
    }

    // ---- showing and hiding ----------------------------------------------

    _reveal() {
        if (this._mode === 'never' || !this._hidden)
            return;
        this._revealed = true;
        this._show(true);
        this._startWatch();
    }

    // A full-screen window is unredirected, so a bar shown over it vanishes once
    // its slide ends: keep the compositor drawing while it is shown.
    _syncUnredirect() {
        const want = this._mode !== 'never' && !this._hidden && !this._panelGone &&
            Boolean(this._layout.primaryMonitor?.inFullscreen);
        if (want === this._unredirectOff)
            return;
        this._unredirectOff = want;
        if (want)
            global.compositor.disable_unredirect();
        else
            global.compositor.enable_unredirect();
    }

    _show(animate) {
        this._setInput(true);
        if (this._strip)
            this._strip.visible = false;
        if (!this._hidden && Main.panel.translation_y === 0) {
            this._syncUnredirect();
            return;
        }
        this._hidden = false;
        this._syncUnredirect();
        this._slide(0, animate);
    }

    _hide(animate) {
        if (this._hidden)
            return;
        this._hidden = true;
        this._revealed = false;
        this._stopWatch();
        this._slide(-this._panelBox.height, animate, () => {
            if (this._hidden)
                this._setInput(false);
            this._syncUnredirect();
        });
        if (this._strip)
            this._strip.visible = true;
    }

    _slide(y, animate, onDone = null) {
        Main.panel.remove_transition('translation-y');
        if (!animate || !St.Settings.get().enable_animations) {
            Main.panel.translation_y = y;
            onDone?.();
            return;
        }
        Main.panel.ease({
            translation_y: y,
            duration: SLIDE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => onDone?.(),
        });
    }

    // A hidden bar must not swallow clicks meant for the window under it.
    _setInput(on) {
        const data = this._chromeData();
        if (!data || !this._saved)
            return;
        const want = on && this._saved.affectsInputRegion;
        if (data.affectsInputRegion === want)
            return;
        data.affectsInputRegion = want;
        this._layout._queueUpdateRegions();
    }

    // ---- leaving the revealed bar ------------------------------------------

    _startWatch() {
        if (this._watch)
            return;
        this._watch = getPointerWatcher().addWatch(WATCH_MS, (x, y) => this._onPointer(x, y));
    }

    _stopWatch() {
        this._watch?.remove();
        this._watch = null;
        this._timers?.remove('hide');
    }

    _onPointer(x, y) {
        const monitor = this._layout.primaryMonitor;
        if (!monitor)
            return;
        const inside = x >= monitor.x && x < monitor.x + monitor.width &&
            y >= monitor.y && y < monitor.y + this._panelBox.height + LEAVE_MARGIN;
        if (inside) {
            this._timers.remove('hide');
            return;
        }
        if (this._timers.has('hide'))
            return;
        this._timers.add('hide', readSetting(this.settings, 'hide-delay', 'i', 500), () => {
            if (this._mustShow()) {
                // Try again once the menu closes or focus leaves.
                this._timers.add('hide', WATCH_MS * 5, () => this._onPointer(...global.get_pointer()));
                return;
            }
            this._revealed = false;
            this._stopWatch();
            this._sync();
        });
    }

    // ---- overview in `always` mode -----------------------------------------

    // Without struts the overview's search entry sits under the bar: move its
    // work area down by the bar height.
    _patchOverview() {
        const layout = Main.overview._overview?._controls?.layout_manager;
        if (!layout?._updateWorkAreaBox || !layout._workAreaBox)
            return;
        const panelBox = this._panelBox;
        this._injections.overrideMethod(layout, '_updateWorkAreaBox', original => function () {
            original.call(this);
            const offset = panelBox.height;
            const [x, y] = this._workAreaBox.get_origin();
            const [w, h] = this._workAreaBox.get_size();
            if (y < offset) {
                this._workAreaBox.set_origin(x, offset);
                this._workAreaBox.set_size(w, Math.max(0, h - (offset - y)));
            }
        });
        this._overviewLayout = layout;
        this._refreshOverview();
    }

    _refreshOverview() {
        try {
            this._overviewLayout?._updateWorkAreaBox();
        } catch (e) {
            this.log.warn('could not refresh the overview work area:', e);
        }
    }
}
