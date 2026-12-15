// Ventana con pestañas de Claude Code (VTE). Instancia única por D-Bus:
//   gjs -m app.js                 mostrar ventana (crea una sesión si no hay)
//   gjs -m app.js --toggle        mostrar / ocultar
//   gjs -m app.js --new           nueva sesión
//   gjs -m app.js --continue      nueva sesión con `claude --continue`
//   gjs -m app.js --tab ID        mostrar y seleccionar esa pestaña
//   gjs -m app.js --send TEXTO    escribir TEXTO + Enter en la pestaña activa (sin mostrar)
//   gjs -m app.js --send-tab ID TEXTO   igual, en la pestaña ID
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import Vte from 'gi://Vte?version=3.91';
import Pango from 'gi://Pango';
import System from 'system';

const CWD = GLib.get_home_dir();
const LOCAL_BIN = GLib.build_filenamev([CWD, '.local', 'bin']);
const CLAUDE = GLib.find_program_in_path('claude') ?? GLib.build_filenamev([LOCAL_BIN, 'claude']);
const STATE_FILE = GLib.build_filenamev([GLib.get_user_cache_dir(), 'beacon', 'app.json']);

let baseEnv = GLib.get_environ();
baseEnv = GLib.environ_setenv(baseEnv, 'PATH', `${LOCAL_BIN}:${GLib.environ_getenv(baseEnv, 'PATH') ?? '/usr/bin:/bin'}`, true);
baseEnv = GLib.environ_setenv(baseEnv, 'TERM', 'xterm-256color', true);
baseEnv = GLib.environ_setenv(baseEnv, 'COLORTERM', 'truecolor', true);

const rgba = s => { const c = new Gdk.RGBA(); c.parse(s); return c; };
const FG = rgba('#e6e6e6');
const BG = rgba('#1c1c1c');
const PALETTE = ['#1c1c1c', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#dcdfe4',
    '#5c6370', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#ffffff'].map(rgba);
const enc = new TextEncoder();

const app = new Adw.Application({
    application_id: 'io.github.proale9710.Beacon',
    flags: Gio.ApplicationFlags.HANDLES_COMMAND_LINE,
});
let win = null, view = null, counter = 0, autoHidAt = 0, hideTimer = 0;
// Margen para que el foco vuelva tras el robo breve de wl-paste (ver notify::is-active).
const HIDE_DELAY_MS = 500;
const tabs = new Map(); // id -> {page, term}

// La extensión lee este archivo para saber qué pestañas existen y cuál está activa.
function saveState() {
    const ids = [...tabs.keys()];
    const active = [...tabs.entries()].find(([, t]) => t.page === view?.selected_page)?.[0] ?? null;
    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(STATE_FILE), 0o700);
        GLib.file_set_contents(STATE_FILE, JSON.stringify({tabs: ids, active,
            visible: !!win?.visible}));
    } catch (e) { logError(e); }
}

function newTab(extraArgs = []) {
    const id = `${GLib.get_monotonic_time()}-${++counter}`;
    const term = new Vte.Terminal({hexpand: true, vexpand: true, scrollback_lines: 20000});
    term.set_colors(FG, BG, PALETTE);
    term.set_font(Pango.FontDescription.from_string('Monospace 10'));
    term.set_size(96, 24);
    const page = view.append(term);
    page.title = 'Claude';
    tabs.set(id, {page, term});
    term.connect('window-title-changed', () => { page.title = term.get_window_title() || 'Claude'; });
    term.connect('child-exited', () => view.close_page(page));
    const env = GLib.environ_setenv(baseEnv, 'BEACON_TAB', id, true);
    term.spawn_async(Vte.PtyFlags.DEFAULT, CWD, [CLAUDE, ...extraArgs], env, GLib.SpawnFlags.DEFAULT,
        null, -1, null, (_t, _pid, err) => { if (err) term.feed(enc.encode(`\r\nError: ${err.message}\r\n`)); });
    // Al enviar lo escrito (Enter sin modificadores tras teclear algo) la hoja se
    // oculta, como un lanzador. Enter sin haber escrito (menús, permisos) no la cierra,
    // ni una línea que empiece por '/' (comandos: abren menús o diálogos) o '!' (shell).
    let typed = false, first = '';
    const keys = new Gtk.EventControllerKey();
    keys.connect('key-pressed', (_c, keyval, _code, mods) => {
        const m = mods & Gtk.accelerator_get_default_mod_mask();
        if (keyval === Gdk.KEY_Return || keyval === Gdk.KEY_KP_Enter) {
            if (!m && typed && first !== '/' && first !== '!' && win?.visible) {
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                    win.hide();
                    saveState();
                    return GLib.SOURCE_REMOVE;
                });
            }
            if (!m) {
                typed = false;
                first = '';
            }
        } else if (keyval === Gdk.KEY_Escape ||
                   ((m & Gdk.ModifierType.CONTROL_MASK) && (keyval === Gdk.KEY_c || keyval === Gdk.KEY_u))) {
            typed = false;  // línea cancelada o borrada
            first = '';
        } else if (!(m & (Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.ALT_MASK)) &&
                   Gdk.keyval_to_unicode(keyval) >= 0x20) {
            if (!typed)
                first = String.fromCodePoint(Gdk.keyval_to_unicode(keyval));
            typed = true;
        }
        return false;
    });
    term.add_controller(keys);
    view.selected_page = page;
    term.grab_focus();
    saveState();
    return id;
}

const current = () => view?.selected_page?.child;

function sendText(text) {
    text = text.replace(/\r?\n/g, ' ').trim();
    if (!text)
        return;
    const term = current();
    if (!term) {
        newTab([text]); // sesión nueva con el texto como primer prompt
        return;
    }
    term.feed_child(enc.encode(text));
    // Enter aparte: si llega pegado al texto el TUI lo trata como pegado y no envía.
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
        term.feed_child(enc.encode('\r'));
        return GLib.SOURCE_REMOVE;
    });
}

function build() {
    Adw.StyleManager.get_default().color_scheme = Adw.ColorScheme.FORCE_DARK;
    win = new Adw.ApplicationWindow({application: app, title: 'Claude', default_width: 780, default_height: 460});
    view = new Adw.TabView({vexpand: true});
    const bar = new Adw.TabBar({view, autohide: true});
    const add = new Gtk.Button({icon_name: 'tab-new-symbolic', tooltip_text: 'New session (Ctrl+Shift+T)'});
    add.connect('clicked', () => newTab());
    bar.end_action_widget = add;

    const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
    box.append(bar);
    box.append(view);
    win.content = box;

    // Cerrar la ventana solo la oculta: las sesiones siguen vivas.
    win.connect('close-request', () => { win.hide(); saveState(); return true; });
    win.connect('notify::visible', saveState);
    // Como un menú desplegable: al perder el foco (clic fuera) se oculta.
    // Se espera un poco antes de ocultarla: en GNOME, wl-paste (Ctrl+V de Claude
    // Code) abre una ventana «wl-clipboard» invisible que roba el foco unos ms y
    // lo devuelve al cerrarse; si el foco vuelve a tiempo, no se oculta.
    win.connect('notify::is-active', () => {
        if (win.is_active) {
            cancelarOcultar();
            return;
        }
        if (!win.visible || hideTimer)
            return;
        hideTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HIDE_DELAY_MS, () => {
            hideTimer = 0;
            if (!win.is_active && win.visible) {
                autoHidAt = GLib.get_monotonic_time();
                win.hide();
            }
            return GLib.SOURCE_REMOVE;
        });
    });
    view.connect('notify::selected-page', () => { saveState(); current()?.grab_focus(); });
    view.connect('close-page', (_v, page) => {
        for (const [id, t] of tabs)
            if (t.page === page) tabs.delete(id);
        return false;
    });
    // Sin pestañas no hay nada que conservar: el proceso termina.
    view.connect('notify::n-pages', () => {
        if (view.n_pages === 0) {
            try { GLib.unlink(STATE_FILE); } catch {}
            app.quit();
        } else {
            saveState();
        }
    });

    const keys = new Gtk.ShortcutController({propagation_phase: Gtk.PropagationPhase.CAPTURE});
    const bind = (accel, fn) => keys.add_shortcut(new Gtk.Shortcut({
        trigger: Gtk.ShortcutTrigger.parse_string(accel),
        action: Gtk.CallbackAction.new(() => { fn(); return true; }),
    }));
    bind('<Ctrl><Shift>t', () => newTab());
    bind('<Ctrl><Shift>w', () => view.selected_page && view.close_page(view.selected_page));
    bind('<Ctrl><Shift>c', () => current()?.copy_clipboard_format(Vte.Format.TEXT));
    bind('<Ctrl><Shift>v', () => current()?.paste_clipboard());
    bind('<Ctrl>Page_Down', () => view.select_next_page());
    bind('<Ctrl>Page_Up', () => view.select_previous_page());
    // Aquí no hay shell para hacer `fg`: Ctrl+Z dejaría la pestaña colgada para siempre.
    bind('<Ctrl>z', () => {});
    win.add_controller(keys);
    watchSessions();
}

function cancelarOcultar() {
    if (hideTimer) {
        GLib.source_remove(hideTimer);
        hideTimer = 0;
    }
}

function toggle() {
    // Clic en la barra con la hoja abierta: perdió el foco por ese clic y tiene
    // la ocultación pendiente; se oculta ya en vez de volver a mostrarla.
    if (hideTimer) {
        cancelarOcultar();
        autoHidAt = GLib.get_monotonic_time();
        win.hide();
        saveState();
        return;
    }
    // Si se acaba de ocultar por el propio clic en la barra, no volver a abrirla.
    if (GLib.get_monotonic_time() - autoHidAt < 400000)
        return;
    if (win.visible && win.is_active) {
        win.hide();
        saveState();
    } else {
        if (!tabs.size)
            newTab();
        show();
    }
}

// Acciones D-Bus para que la extensión responda al instante sin lanzar procesos.
const toggleAction = new Gio.SimpleAction({name: 'toggle'});
toggleAction.connect('activate', () => { if (!win) build(); toggle(); });
app.add_action(toggleAction);
const tabAction = new Gio.SimpleAction({name: 'tab', parameter_type: new GLib.VariantType('s')});
tabAction.connect('activate', (_a, v) => {
    if (!win) build();
    const t = tabs.get(v.unpack());
    if (t) view.selected_page = t.page;
    if (!tabs.size) newTab();
    show();
});
app.add_action(tabAction);

// Cuando una sesión de una pestaña termina (✓) o necesita respuesta (⚠) tras estar
// trabajando, abrir la ventana en esa pestaña como si se hiciera clic. Si ya está
// visible no se cambia de pestaña, para no interrumpir lo que se esté escribiendo.
const SESS_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'beacon', 'sessions']);
const lastState = new Map(); // sesión -> estado visto
let sessMonitor = null;

function checkSessions() {
    let en;
    try {
        en = Gio.File.new_for_path(SESS_DIR).enumerate_children('standard::name', 0, null);
    } catch {
        return;
    }
    let popTab = null;
    for (let i = en.next_file(null); i; i = en.next_file(null)) {
        if (!i.get_name().endsWith('.json'))
            continue;
        let s;
        try {
            const [, data] = GLib.file_get_contents(GLib.build_filenamev([SESS_DIR, i.get_name()]));
            s = JSON.parse(new TextDecoder().decode(data));
        } catch {
            continue;
        }
        if (!s?.session || !tabs.has(s.tab))
            continue;
        const prev = lastState.get(s.session);
        lastState.set(s.session, s.state);
        if (prev && prev !== s.state && (s.state === 'waiting' || (s.state === 'done' && prev === 'working')))
            popTab = s.tab;
    }
    en.close(null);
    if (popTab)
        pendingPop = popTab;
    tryPop();
}

// Abrirse sola mientras el usuario escribe en otra ventana le roba las teclas
// (un Ctrl+Z ajeno suspendió a Claude): esperar a que lleve IDLE_POP_MS sin tocar nada.
const IDLE_POP_MS = 2000;
let pendingPop = null;
let popTimer = 0;

function idleMs() {
    try {
        const r = Gio.DBus.session.call_sync('org.gnome.Mutter.IdleMonitor', '/org/gnome/Mutter/IdleMonitor/Core',
            'org.gnome.Mutter.IdleMonitor', 'GetIdletime', null, null, Gio.DBusCallFlags.NONE, 500, null);
        return Number(r.deepUnpack()[0]);
    } catch {
        return Infinity;  // sin IdleMonitor (no es GNOME): como antes
    }
}

function tryPop() {
    if (popTimer || !pendingPop)
        return;
    if (!win || win.visible || !tabs.has(pendingPop)) {
        pendingPop = null;
        return;
    }
    const idle = idleMs();
    if (idle < IDLE_POP_MS) {
        popTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, IDLE_POP_MS - idle + 50, () => {
            popTimer = 0;
            tryPop();
            return GLib.SOURCE_REMOVE;
        });
        return;
    }
    view.selected_page = tabs.get(pendingPop).page;
    pendingPop = null;
    show();
}

function watchSessions() {
    GLib.mkdir_with_parents(SESS_DIR, 0o700);
    checkSessions(); // estado inicial, sin abrir nada
    let idle = 0;
    sessMonitor = Gio.File.new_for_path(SESS_DIR).monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
    sessMonitor.connect('changed', () => {
        if (idle)
            return;
        idle = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            idle = 0;
            checkSessions();
            return GLib.SOURCE_REMOVE;
        });
    });
}

function show() {
    win.present();
    current()?.grab_focus();
    saveState();
}

app.connect('command-line', (_app, cl) => {
    const args = cl.get_arguments().slice(1);
    const first = !win;
    if (first)
        build();
    const cmd = args[0] ?? '';
    if (cmd === '--send' || cmd === '--send-tab') {
        const t = cmd === '--send-tab' ? tabs.get(args[1]) : null;
        if (t)
            view.selected_page = t.page;
        sendText(args.slice(cmd === '--send-tab' ? 2 : 1).join(' '));
        if (first)
            show(); // primera vez: mostrarla para que la sesión tenga tamaño real
    } else if (cmd === '--new') {
        newTab();
        show();
    } else if (cmd === '--continue') {
        newTab(['--continue']);
        show();
    } else if (cmd === '--tab') {
        const t = tabs.get(args[1]);
        if (t)
            view.selected_page = t.page;
        if (!tabs.size)
            newTab();
        show();
    } else if (cmd === '--toggle' && !first) {
        toggle();
    } else {
        if (!tabs.size)
            newTab();
        show();
    }
    return 0;
});

app.run([System.programInvocationName, ...ARGV]);
