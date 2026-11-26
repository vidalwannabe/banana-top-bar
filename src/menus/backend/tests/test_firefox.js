import {assertEqual} from './helpers.js';
import {findBookmark} from '../firefox.js';

// [id, parent, position, type, title, guid, url] as firefox.js reads them.
const ROWS = [
    [1, 0, 0, 2, '', 'root________', ''],
    [2, 1, 0, 2, 'menu', 'menu________', ''],
    [3, 1, 1, 2, 'toolbar', 'toolbar_____', ''],
    [5, 1, 3, 2, 'unfiled', 'unfiled_____', ''],
    [6, 1, 4, 2, 'mobile', 'mobile______', ''],
    [10, 2, 0, 1, 'News', 'a', 'https://news.example/'],
    [11, 3, 0, 1, 'Mail', 'b', 'https://mail.example/'],
    [12, 3, 1, 2, 'Music', 'c', ''],
    [13, 12, 0, 1, 'Covers', 'd', 'https://covers.example/'],
    [14, 12, 1, 1, 'Covers', 'e', 'https://covers2.example/'],
    [15, 3, 2, 1, 'Music', 'f', 'https://music.example/'],
    [16, 5, 0, 1, 'Mail', 'g', 'https://other-mail.example/'],
    [17, 6, 0, 1, '', 'h', 'https://example.org/docs/page.html'],
];

const seg = (label, n = 0) => ({label, n});

export const tests = {
    bookmarksByLabelPath() {
        // Below the Bookmarks menu; the first label of a root submenu is localized.
        assertEqual(findBookmark(ROWS, [seg('News')]), 'https://news.example/');
        assertEqual(findBookmark(ROWS, [seg('Barra de favoritos'), seg('Music'), seg('Covers')]),
            'https://covers.example/');
        assertEqual(findBookmark(ROWS, [seg('Barra de favoritos'), seg('Music'), seg('Covers', 1)]),
            'https://covers2.example/');
        // A folder and a bookmark with the same label.
        assertEqual(findBookmark(ROWS, [seg('Toolbar'), seg('Music', 1)]), 'https://music.example/');
        // No title: the label Firefox makes from the URL.
        assertEqual(findBookmark(ROWS, [seg('Mobile'), seg('example.org/…/page.html')]),
            'https://example.org/docs/page.html');
    },

    notBookmarks() {
        // The same path in two root folders: can't tell which.
        assertEqual(findBookmark(ROWS, [seg('Any'), seg('Mail')]), null);
        assertEqual(findBookmark(ROWS, [seg('Manage Bookmarks')]), null);
        assertEqual(findBookmark(ROWS, [seg('Toolbar'), seg('Music')]), null); // a folder
        assertEqual(findBookmark(ROWS, [seg('Toolbar'), seg('Nope')]), null);
        assertEqual(findBookmark([], [seg('News')]), null);
    },
};
