import {BananaModule} from '../../shared/module.js';
import {getBoolean} from './util.js';
import {ClockWidget} from './clock.js';
import {SearchWidget} from './search.js';
import {DndWidget} from './dnd.js';

// Each widget lives in its own file and is enabled while `active()` is true.
// `keys` are the settings that can change `active()`; settings that only
// change how an active widget looks are handled inside the widget.
// The order here is also the enable order (disable runs in reverse).
const WIDGETS = [
    {Class: ClockWidget, keys: [], active: () => true},
    {Class: DndWidget, keys: ['show-dnd-indicator'],
        active: s => getBoolean(s, 'show-dnd-indicator', true)},
    {Class: SearchWidget, keys: ['show-search-button'],
        active: s => getBoolean(s, 'show-search-button', true)},
];

export class StatusWidgetsModule extends BananaModule {
    enable() {
        this._widgets = WIDGETS.map(spec => ({spec, instance: null}));
        const keys = new Set(WIDGETS.flatMap(spec => spec.keys));
        for (const key of keys) {
            if (this.settings.settings_schema.has_key(key))
                this.onSetting(key, () => this._syncAll());
        }
        this._syncAll();
    }

    disable() {
        super.disable();
        for (const w of [...(this._widgets ?? [])].reverse())
            this._stop(w);
        this._widgets = null;
    }

    _syncAll() {
        for (const w of this._widgets) {
            let want = false;
            try {
                want = w.spec.active(this.settings);
            } catch (e) {
                this.log.error(e);
            }
            if (want)
                this._start(w);
            else
                this._stop(w);
        }
    }

    // A failing widget is logged and skipped; the others keep working.
    _start(w) {
        if (w.instance)
            return;
        const instance = new w.spec.Class(this);
        try {
            instance.enable();
            w.instance = instance;
        } catch (e) {
            this.log.error(`${w.spec.Class.name} failed to enable:`, e);
            try {
                instance.disable();
            } catch {}
        }
    }

    _stop(w) {
        if (!w.instance)
            return;
        const {instance} = w;
        w.instance = null;
        try {
            instance.disable();
        } catch (e) {
            this.log.error(`${w.spec.Class.name} failed to disable:`, e);
        }
    }
}
