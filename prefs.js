/** @file Preferences window. Each page lives in src/prefs/. */
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {aboutPage} from './src/prefs/about.js';
import {appearancePage} from './src/prefs/appearance.js';
import {autohidePage} from './src/prefs/autohide.js';
import {generalPage} from './src/prefs/general.js';
import {menusPage} from './src/prefs/menus.js';
import {PrefsContext} from './src/prefs/rows.js';
import {statusPage} from './src/prefs/status.js';

export default class BananaTopBarPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const ctx = new PrefsContext(this.getSettings(), window, this.metadata);
        window.set_default_size(720, 760);
        window.search_enabled = true;
        for (const makePage of [generalPage, appearancePage, autohidePage, menusPage, statusPage, aboutPage])
            window.add(makePage(ctx));
    }
}
