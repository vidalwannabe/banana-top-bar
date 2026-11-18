// Prefixed logging, so the journal shows which module a message comes from:
//   journalctl --user -f -o cat /usr/bin/gnome-shell | grep 'Banana'
export function makeLogger(tag) {
    const prefix = `[Banana Top Bar:${tag}]`;
    return {
        debug: (...a) => console.debug(prefix, ...a),
        log: (...a) => console.log(prefix, ...a),
        warn: (...a) => console.warn(prefix, ...a),
        error: (...a) => console.error(prefix, ...a),
    };
}
