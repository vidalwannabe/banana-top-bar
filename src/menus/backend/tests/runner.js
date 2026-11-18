import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import System from 'system';

// Test runner: registers the signals.js shim GResource, then imports each
// test module and runs its exported `tests` (name -> async function).
// Started by run.sh; does nothing when imported (scripts/check.sh imports
// every file).
const TESTS = ['test_util.js', 'test_dbusmenu.js', 'test_gtkmenu.js'];

async function main([resourcePath, ...only]) {
    Gio.resources_register(Gio.Resource.load(resourcePath));
    let failed = 0, passed = 0;
    for (const file of TESTS) {
        const module = await import(`./${file}`);
        for (const [name, fn] of Object.entries(module.tests)) {
            if (only.length && !only.some(o => file.includes(o) || name.includes(o)))
                continue;
            try {
                await fn();
                passed++;
                print(`PASS ${file} ${name}`);
            } catch (e) {
                failed++;
                print(`FAIL ${file} ${name}: ${e.message}\n${e.stack}`);
            }
        }
    }
    print(`${passed} passed, ${failed} failed`);
    return failed ? 1 : 0;
}

if (System.programPath === GLib.filename_from_uri(import.meta.url)[0]) {
    const loop = new GLib.MainLoop(null, false);
    let status = 1;
    main(ARGV).then(s => {
        status = s;
    }).catch(e => {
        print(`ERROR ${e.message}\n${e.stack}`);
    }).finally(() => loop.quit());
    loop.run();
    System.exit(status);
}
