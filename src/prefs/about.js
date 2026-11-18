/** @file About page: name, version, website and license. */
import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {page} from './rows.js';

const LICENSE_URL = 'https://www.gnu.org/licenses/gpl-3.0.html';

export function aboutPage(ctx) {
    const {metadata} = ctx;
    const p = page(_('About'), 'help-about-symbolic');

    const info = new Adw.PreferencesGroup({
        title: GLib.markup_escape_text(metadata.name, -1),
        description: GLib.markup_escape_text(metadata.description ?? '', -1),
    });
    info.add(valueRow(_('Version'), metadata['version-name'] ?? String(metadata.version ?? '')));
    if (metadata.url) {
        info.add(linkRow(_('Website'), metadata.url));
        // Only GitHub repositories have a known issues page.
        if (metadata.url.startsWith('https://github.com/'))
            info.add(linkRow(_('Report an Issue'), `${metadata.url.replace(/\/$/, '')}/issues`));
    }
    info.add(linkRow(_('License'), LICENSE_URL,
        _('GNU General Public License, version 3 or later (GPL-3.0-or-later)')));
    p.add(info);

    return p;
}

function valueRow(title, value) {
    const row = new Adw.ActionRow({title});
    row.add_suffix(new Gtk.Label({
        label: value,
        selectable: true,
        valign: Gtk.Align.CENTER,
        css_classes: ['dim-label'],
    }));
    return row;
}

function linkRow(title, uri, subtitle = uri) {
    const row = new Adw.ActionRow({
        title,
        subtitle: GLib.markup_escape_text(subtitle, -1),
        activatable: true,
        tooltip_text: uri,
    });
    row.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic', valign: Gtk.Align.CENTER}));
    row.connect('activated', () => {
        new Gtk.UriLauncher({uri}).launch(row.get_root(), null, (launcher, result) => {
            try {
                launcher.launch_finish(result);
            } catch (e) {
                logError(e, `Banana Top Bar: could not open ${uri}`);
            }
        });
    });
    return row;
}
