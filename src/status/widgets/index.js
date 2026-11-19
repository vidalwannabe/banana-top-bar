import {BananaModule} from '../../shared/module.js';
import {ClockWidget} from './clock.js';
import {SearchWidget} from './search.js';
import {DndWidget} from './dnd.js';
import {SplitIndicatorsWidget} from './split.js';
import {NowPlayingWidget} from './nowPlaying.js';
import {PrivacyWidget} from './privacy.js';
import {UserSwitcherWidget} from './userSwitcher.js';

// Widgets run while the module is on, a widget with `key` only while that key is
// on; the Status Items list in prefs (status-hidden) decides which ones the bar
// shows. Listed in enable order (disable runs in reverse).
const WIDGETS = [
    {Class: ClockWidget},
    {Class: DndWidget},
    {Class: SearchWidget},
    {Class: SplitIndicatorsWidget, key: 'split-system-indicators'},
    {Class: NowPlayingWidget},
    {Class: PrivacyWidget},
    {Class: UserSwitcherWidget},
];

export class StatusWidgetsModule extends BananaModule {
    enable() {
        this._widgets = WIDGETS.map(spec => ({...spec, instance: null}));
        for (const {key} of this._widgets) {
            if (key)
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
            if (!w.key || this.settings.get_boolean(w.key))
                this._start(w);
            else
                this._stop(w);
        }
    }

    // A failing widget is logged and skipped; the others keep working.
    _start(w) {
        if (w.instance)
            return;
        const instance = new w.Class(this);
        try {
            instance.enable();
            w.instance = instance;
        } catch (e) {
            this.log.error(`${w.Class.name} failed to enable:`, e);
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
            this.log.error(`${w.Class.name} failed to disable:`, e);
        }
    }
}
