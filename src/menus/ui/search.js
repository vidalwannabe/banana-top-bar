// The search at the top of the Help menu: an entry that filters every item of
// the focused app's menus (and the built-in App and Window menus) and lists
// the matches as "Edit › Find…" rows.
//
//   const search = new HelpSearch(timers, () => promiseOfEntries);
//   menu.addMenuItem(search.section);
//   search.reset();        // when the menu closes or the app changes
//   search.focusEntry();   // put the keyboard in the entry
//
// Entries: {path: ['Edit', 'Find…'], enabled, accel, run()}.
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {makeLogger} from '../../shared/log.js';
import {BananaMenuItem} from './render.js';
import {PATH_SEPARATOR, filterEntries} from './logic.js';

const log = makeLogger('menu-ui');
const FILTER_DELAY_MS = 120;
const MAX_RESULTS = 12;

export class HelpSearch {
    constructor(timers, loadEntries) {
        this._timers = timers;
        this._loadEntries = loadEntries;
        this._entries = null;
        this._loading = null;
        this._generation = 0;
        this._results = [];

        this.section = new PopupMenu.PopupMenuSection();

        this._entryItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'banana-menu-ui-search-item',
        });
        this.entry = new St.Entry({
            hint_text: _('Search menus'),
            style_class: 'banana-menu-ui-search-entry',
            can_focus: true,
            x_expand: true,
        });
        this.entry.set_primary_icon(new St.Icon({icon_name: 'edit-find-symbolic', style_class: 'popup-menu-icon'}));
        this._entryItem.add_child(this.entry);
        this.section.addMenuItem(this._entryItem);

        this._resultsSection = new PopupMenu.PopupMenuSection();
        this.section.addMenuItem(this._resultsSection);

        this.entry.clutter_text.connect('text-changed', () => {
            this._timers.debounce('help-search', FILTER_DELAY_MS, () => this._update());
        });
        this.entry.clutter_text.connect('activate', () => this._activateFirst());
        this.entry.clutter_text.connect('key-press-event', (_a, event) => this._onEntryKey(event));
    }

    focusEntry() {
        this.entry.grab_key_focus();
    }

    // Drops the text, the results and the collected entries.
    reset() {
        this._generation++;
        this._entries = null;
        this._loading = null;
        this.entry.set_text('');
        this._resultsSection.removeAll();
        this._results = [];
    }

    destroy() {
        this._generation++;
        this.section.destroy();
    }

    async _ensureEntries() {
        if (this._entries)
            return this._entries;
        if (!this._loading) {
            const generation = this._generation;
            this._loading = Promise.resolve()
                .then(() => this._loadEntries())
                .catch(e => {
                    log.error('collecting menu items failed:', e);
                    return [];
                })
                .then(entries => {
                    if (generation === this._generation)
                        this._entries = entries ?? [];
                    return entries ?? [];
                });
        }
        return this._loading;
    }

    async _update() {
        const generation = this._generation;
        const query = this.entry.get_text();
        if (!query.trim()) {
            this._show([]);
            return;
        }
        const entries = await this._ensureEntries();
        if (generation !== this._generation || query !== this.entry.get_text())
            return;
        this._show(filterEntries(entries, query, MAX_RESULTS));
    }

    _show(matches) {
        this._resultsSection.removeAll();
        this._results = [];
        if (!matches.length) {
            if (this.entry.get_text().trim()) {
                const none = new BananaMenuItem({label: _('No Results'), styleClass: 'banana-menu-ui-placeholder'});
                none.setSensitive(false);
                this._resultsSection.addMenuItem(none);
            }
            return;
        }
        for (const match of matches) {
            const row = new BananaMenuItem({
                label: match.path.join(PATH_SEPARATOR),
                accel: match.accel ?? null,
                styleClass: 'banana-menu-ui-search-result',
            });
            if (match.enabled === false)
                row.setSensitive(false);
            row.connect('activate', () => {
                try {
                    match.run();
                } catch (e) {
                    log.error(`running "${match.path.at(-1)}" failed:`, e);
                }
            });
            this._resultsSection.addMenuItem(row);
            this._results.push({row, match});
        }
    }

    _activateFirst() {
        const first = this._results.find(r => r.match.enabled !== false);
        if (first)
            first.row.activate(Clutter.get_current_event());
    }

    _onEntryKey(event) {
        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Down && this._results.length) {
            const first = this._results.find(r => r.row.reactive);
            first?.row.grab_key_focus();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }
}
