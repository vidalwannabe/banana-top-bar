#!/usr/bin/env bash
# Static checks that run without a GNOME Shell session:
#  - every .js file parses (gjs reports SyntaxError at parse time; an
#    ImportError for resource:/// or gi:// imports is expected outside the shell)
#  - the GSettings schema compiles in strict mode
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
fail=0
checker="$(mktemp --suffix=.js)"
cat > "$checker" <<'JS'
const [file] = ARGV;
import(`file://${file}`).then(() => print('ok')).catch(e => {
    if (e instanceof SyntaxError || e.name === 'SyntaxError')
        print(`SYNTAX ${e.message} (${e.fileName ?? file}:${e.lineNumber ?? '?'})`);
    else
        print('ok');
});
JS
while IFS= read -r -d '' f; do
    out="$(timeout 10 gjs -m "$checker" "$f" 2>&1 | grep -E '^(SYNTAX|ok)' | head -1)"
    if [[ "$out" != ok ]]; then echo "FAIL $f: ${out:-no output}"; fail=1; fi
done < <(find "$ROOT" -name '*.js' -not -path '*/.git/*' -not -path '*/node_modules/*' -print0)
rm -f "$checker"
if ! glib-compile-schemas --strict --dry-run "$ROOT/schemas"; then echo "FAIL schema"; fail=1; fi
[[ $fail == 0 ]] && echo "check: all good"
exit $fail
