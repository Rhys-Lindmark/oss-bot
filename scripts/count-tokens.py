#!/usr/bin/env python3
# Token usage per Claude Code session and subagent, for the tokens fields in
# public/prs.json and public/hunts.json. Reads only usage numbers, timestamps,
# model ids and subagent descriptions; never message text.
#
#   python3 -I scripts/count-tokens.py ~/.claude/projects/<project-dir> [out.json]
import json, glob, os, sys
P = sys.argv[1]
def summ(path):
    seen = {}
    first = last = None
    models = set()
    with open(path) as f:
        for line in f:
            try: o = json.loads(line)
            except: continue
            ts = o.get('timestamp')
            if ts:
                first = first or ts; last = ts
            m = o.get('message') or {}
            u = m.get('usage') if isinstance(m, dict) else None
            if o.get('type') == 'assistant' and u:
                mid = m.get('id') or o.get('uuid')
                seen[mid] = u
                if m.get('model'): models.add(m['model'])
    t = {'input': 0, 'output': 0, 'cache_write': 0, 'cache_read': 0, 'calls': len(seen)}
    for u in seen.values():
        t['input'] += u.get('input_tokens', 0) or 0
        t['output'] += u.get('output_tokens', 0) or 0
        t['cache_write'] += u.get('cache_creation_input_tokens', 0) or 0
        t['cache_read'] += u.get('cache_read_input_tokens', 0) or 0
    return t, first, last, sorted(models)
rows = []
for sess in sorted(glob.glob(os.path.join(P, '*.jsonl'))):
    sid = os.path.basename(sess)[:-6]
    t, a, b, mo = summ(sess)
    rows.append(dict(kind='session', id=sid, desc='', first=a, last=b, models=mo, **t))
    for sa in sorted(glob.glob(os.path.join(P, sid, 'subagents', '*.jsonl'))):
        aid = os.path.basename(sa)[6:-6]
        meta = sa[:-6] + '.meta.json'
        desc = ''
        if os.path.exists(meta):
            md = json.load(open(meta)); desc = md.get('description') or md.get('agentType') or ''
        t, a, b, mo = summ(sa)
        rows.append(dict(kind='agent', id=aid, parent=sid[:8], desc=desc, first=a, last=b, models=mo, **t))
if len(sys.argv) > 2: json.dump(rows, open(sys.argv[2], 'w'), indent=1)
for r in rows:
    print(f"{r['kind'][:5]} {r['id'][:10]:10} {str(r['first'])[:16]} {r['calls']:5} in={r['input']:>9} out={r['output']:>8} cw={r['cache_write']:>10} cr={r['cache_read']:>11} {','.join(r['models'])[:30]} | {r['desc'][:60]}")
