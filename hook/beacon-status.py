#!/usr/bin/python3
"""Hook de Claude Code -> ~/.cache/beacon/sessions/<session_id>.json (lo lee Beacon).

Campos:
  state     working | waiting | done
  activity  qué hace AHORA (Pensando…, Bash: npm test, Esperando permiso…)
  text      última línea '▸ …' del turno (o primera línea del último mensaje)
  full      último mensaje completo del asistente
  progress  [n, m] si la línea ▸ trae '[n/m]'
  tab       id de pestaña de la app Beacon (si la sesión corre ahí)
"""
import json, os, re, sys, time

DIR = os.path.expanduser('~/.cache/beacon/sessions')
KNOWN_EVENTS = {'UserPromptSubmit', 'SessionStart', 'SessionEnd', 'PreToolUse', 'PostToolUse',
                'Notification', 'Stop', 'SubagentStop', 'PreCompact'}


def clean(s):
    s = re.sub(r'[*`_#>]+', '', s).strip()
    return s if s.startswith('▸') else re.sub(r'^[-•\d.)\s]+', '', s).strip()


def is_prompt(o):
    """Entrada 'user' que es un prompt real (no tool_result, no meta/recordatorio)."""
    if o.get('type') != 'user' or o.get('isMeta') or o.get('isCompactSummary'):
        return False
    c = (o.get('message') or {}).get('content')
    if isinstance(c, str):
        return not c.lstrip().startswith('<')
    if isinstance(c, list):
        if any(b.get('type') == 'tool_result' for b in c):
            return False
        return any(b.get('type') == 'text' and not b.get('text', '').lstrip().startswith('<') for b in c)
    return False


def turn_texts(path):
    """Textos del asistente en el turno actual, en orden."""
    try:
        with open(path, 'rb') as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - 600_000))
            lines = f.read().decode('utf-8', 'ignore').splitlines()
    except (OSError, TypeError):
        return []
    out = []
    for line in reversed(lines):
        try:
            o = json.loads(line)
        except ValueError:
            continue
        if is_prompt(o):
            break
        if o.get('type') == 'assistant':
            c = (o.get('message') or {}).get('content')
            if isinstance(c, list):
                t = '\n'.join(b.get('text', '') for b in c if b.get('type') == 'text').strip()
                if t:
                    out.append(t)
    return out[::-1]


def summarize(texts):
    """(línea corta, progreso) a partir de la última línea ▸ del turno."""
    for t in reversed(texts):
        marked = [l for l in t.splitlines() if l.lstrip().startswith('▸')]
        if marked:
            short = clean(marked[-1])
            break
    else:
        lines = [l for l in (texts[-1] if texts else '').splitlines() if l.strip()]
        short = clean(lines[0]) if lines else ''
    short = short.lstrip('▸ ').strip()
    m = re.search(r'\[(\d+)\s*/\s*(\d+)\]', short)
    progress = [int(m[1]), int(m[2])] if m and int(m[2]) > 0 else None
    if m:
        short = (short[:m.start()] + short[m.end():]).strip(' ·-—:')
    return re.sub(r'\s+', ' ', short), progress


def tool_activity(name, inp):
    inp = inp or {}
    if name == 'Bash':
        d = inp.get('description') or inp.get('command', '')
    elif name in ('Read', 'Edit', 'Write', 'NotebookEdit'):
        d = os.path.basename(inp.get('file_path') or inp.get('notebook_path') or '')
    elif name in ('Grep', 'Glob'):
        d = inp.get('pattern', '')
    elif name in ('Agent', 'Task'):
        d = inp.get('description', '')
    elif name in ('WebFetch',):
        d = inp.get('url', '')
    elif name in ('WebSearch',):
        d = inp.get('query', '')
    else:
        d = inp.get('description', '')
    name = re.sub(r'^mcp__[^_]+(?:_[^_]+)*?__', '', name)
    d = re.sub(r'\s+', ' ', str(d)).strip()
    return f'{name}: {d[:80]}' if d else name


def proc_start(pid):
    """Instante de arranque del proceso (para no confundir PIDs reutilizados)."""
    try:
        with open(f'/proc/{pid}/stat') as f:
            return f.read().rsplit(')', 1)[1].split()[19]
    except (OSError, IndexError):
        return None


def claude_pid():
    """PID del proceso claude que lanzó este hook (subiendo por los padres)."""
    pid = os.getppid()
    for _ in range(6):
        try:
            with open(f'/proc/{pid}/stat') as f:
                st = f.read()
            comm = st[st.index('(') + 1:st.rindex(')')]
            ppid = int(st.rsplit(')', 1)[1].split()[1])
        except (OSError, ValueError, IndexError):
            return None
        if comm == 'claude':
            return pid
        if ppid <= 1:
            return None
        pid = ppid
    return None


def prune_dead(keep):
    """Borra sesiones cuyo proceso claude ya no existe (cerradas sin SessionEnd)."""
    try:
        names = os.listdir(DIR)
    except OSError:
        return
    for n in names:
        if not n.endswith('.json') or n == keep:
            continue
        fp = os.path.join(DIR, n)
        try:
            with open(fp) as f:
                o = json.load(f)
        except (OSError, ValueError):
            continue
        pid = o.get('pid')
        if pid and proc_start(pid) != o.get('pid_start'):
            try:
                os.remove(fp)
            except OSError:
                pass


def main():
    d = json.load(sys.stdin)
    ev = d.get('hook_event_name', '')
    # Cursor también lee ~/.claude/settings.json y llama a este hook con eventos
    # en camelCase (preToolUse, stop, sessionEnd…): no es Claude Code, se ignora.
    if ev not in KNOWN_EVENTS or 'cursor_version' in d:
        return
    sid = d.get('session_id') or 'unknown'
    path = os.path.join(DIR, f'{sid}.json')

    if ev == 'SessionEnd':
        try:
            os.remove(path)
        except OSError:
            pass
        return

    try:
        with open(path) as f:
            s = json.load(f)
    except (OSError, ValueError):
        s = {}

    tpath = d.get('transcript_path')
    texts = turn_texts(tpath)
    if ev == 'UserPromptSubmit':
        prompt = re.sub(r'\s+', ' ', d.get('prompt', '')).strip()
        s.update(state='working', activity='Thinking…', text='', progress=None,
                 prompt=prompt[:300], full='')
    elif ev == 'SessionStart':
        s.setdefault('state', 'done')
        s.setdefault('text', 'Session started')
        s['activity'] = ''
    elif ev == 'PreToolUse':
        s.update(state='working', activity=tool_activity(d.get('tool_name', ''), d.get('tool_input')))
    elif ev == 'PostToolUse':
        # Mantener la última acción visible hasta la siguiente (si no, parpadea a "Pensando…").
        s.update(state='working', activity=tool_activity(d.get('tool_name', ''), d.get('tool_input')))
    elif ev == 'Notification':
        msg = d.get('message') or 'Claude needs your attention'
        if 'waiting for your input' in msg.lower() and s.get('state') == 'done':
            return  # aviso de inactividad tras terminar: no es una pregunta nueva
        s.update(state='waiting', activity=msg)
    elif ev in ('Stop', 'SubagentStop'):
        if ev == 'SubagentStop':
            s.update(activity='Thinking…')
        else:
            s.update(state='done', activity='')
    elif ev == 'PreCompact':
        s.update(state='working', activity='Compacting context…')

    if ev == 'UserPromptSubmit':
        texts = []
    elif ev == 'Stop' and d.get('last_assistant_message'):
        texts = texts + [d['last_assistant_message']]
    apply_texts(s, texts)
    s.setdefault('started', time.time())
    s.update(session=sid, cwd=d.get('cwd'), ts=time.time(), tab=os.environ.get('BEACON_TAB'))
    write(path, s)
    if not s.get('pid') or proc_start(s['pid']) != s.get('pid_start'):
        pid = claude_pid()
        if pid:
            s.update(pid=pid, pid_start=proc_start(pid))
            write(path, s)
    prune_dead(f'{sid}.json')

    if ev in ('UserPromptSubmit', 'SessionStart'):
        return
    # Claude Code a veces aún no ha volcado el último mensaje al transcript cuando
    # corre el hook: un hijo desacoplado lo relee un momento después sin bloquear.
    if os.fork():
        return
    os.setsid()
    if os.fork():
        os._exit(0)
    for fd in (0, 1, 2):
        try:
            os.close(fd)
        except OSError:
            pass
    for delay in (0.4, 1.0, 2.0):
        time.sleep(delay)
        new = turn_texts(tpath)
        try:
            with open(path) as f:
                cur = json.load(f)
        except (OSError, ValueError):
            os._exit(0)
        if new and new != texts and cur.get('prompt') == s.get('prompt'):
            apply_texts(cur, new)
            write(path, cur)
            texts = new
    os._exit(0)


def apply_texts(s, texts):
    if texts:
        s['text'], s['progress'] = summarize(texts)
        s['full'] = texts[-1][:6000]


def write(path, s):
    # Guarda prompts y respuestas: solo legible por el usuario.
    os.makedirs(DIR, mode=0o700, exist_ok=True)
    tmp = f'{path}.{os.getpid()}.tmp'
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as f:
        json.dump(s, f)
    os.replace(tmp, path)


try:
    main()
except Exception:
    pass  # nunca bloquear a Claude por la barra
