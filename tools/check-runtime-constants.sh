#!/bin/sh
# check-runtime-constants: si-word constants of the web runtime must not share
# an address. Reads every I_* constant declared in examples/web-runtime/*.blood
# and rejects duplicate values (stride/capacity constants are not addresses).
set -eu
cd "$(dirname "$0")/.."
python3 - <<'PY'
import glob, re, sys
pat = re.compile(r'^\s*(?:pub\s+)?const\s+(I_[A-Z0-9_]+)\s*:\s*(?:u32|u64)\s*=\s*([0-9][0-9_]*)(?:u32|u64)?\s*$')
by_val = {}
for path in sorted(glob.glob('examples/web-runtime/*.blood')):
    for lineno, raw in enumerate(open(path, encoding='utf-8'), 1):
        m = pat.match(raw.strip())
        if not m:
            continue
        name, expr = m.groups()
        if name.endswith('_STRIDE') or name.endswith('_CAP'):
            continue
        val = int(expr.replace('_', ''))
        by_val.setdefault(val, []).append((name, path, lineno))
bad = []
for val, defs in sorted(by_val.items()):
    if len(defs) > 1:
        where = ', '.join('%s:%d %s' % (p, l, n) for n, p, l in defs)
        bad.append('si word %d used by %s' % (val, where))
if bad:
    for line in bad:
        print('check-runtime-constants: ' + line, file=sys.stderr)
    sys.exit(1)
print('ok: runtime I_* constants do not overlap (%d addresses)' % len(by_val))
PY
