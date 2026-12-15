import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const APP_ID = 'io.github.proale9710.Beacon';
const CACHE = GLib.build_filenamev([GLib.get_user_cache_dir(), 'beacon']);
const SESS_DIR = GLib.build_filenamev([CACHE, 'sessions']);
const APP_FILE = GLib.build_filenamev([CACHE, 'app.json']);
const BAR_W = 40;
const SHEET_H = 340;      // alto de la hoja desplegable
const SHEET_MIN_W = 520;  // ancho mínimo si la extensión ocupa poco
const MAX_SEGS = 4;
const SHEET_GAP = 6;      // separación entre la barra y la hoja
const ANIM_MS = 90;       // transición de apertura
const MAX_AGE = 24 * 3600;      // sesiones sin actividad en 24 h se borran
const STALE_WORKING = 20 * 60;  // 'working' sin novedades en 20 min: probablemente murió
const ICON = {working: '⋯ ', waiting: '⚠ ', done: '✓ '};
// Spinner de Claude Code (ida y vuelta), solo mientras alguna sesión trabaja.
const SPIN = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];
const SPIN_MS = 120;
const SEP_GAP = 8;  // spacing de .beacon-segs
const dec = new TextDecoder();

const isOurs = w => w && (w.get_wm_class() === APP_ID || w.get_gtk_application_id() === APP_ID);

function readJson(path) {
    try {
        const [, data] = GLib.file_get_contents(path);
        return JSON.parse(dec.decode(data));
    } catch {
        return null;
    }
}

// Reacciona a eventos (clic, foco, inotify de ~/.cache/beacon). El único timer
// es el del spinner, y solo existe mientras alguna sesión está trabajando.
export default class Beacon extends Extension {
    enable() {
        this._sessions = [];
        this._app = null;
        this._shownSession = null;
        this._spinners = [];
        this._spinFrame = 0;
        this._spinId = 0;

        this._btn = new PanelMenu.Button(0.0, 'Claude', false);
        const box = new St.BoxLayout({style_class: 'beacon-box'});
        box.add_child(new St.Icon({
            gicon: Gio.icon_new_for_string(`${this.path}/beacon-symbolic.svg`),
            style_class: 'system-status-icon',
        }));
        // Un segmento por sesión, separados por │ (se rellena en _refresh).
        this._segs = new St.BoxLayout({style_class: 'beacon-segs', x_expand: true});
        box.add_child(this._segs);
        this._btn.add_child(box);
        this._buildMenu();

        // GNOME 51 abre el menú con un ClickGesture propio (no con eventos), así que:
        // su gesto solo atiende al clic derecho (menú de sesiones) y uno nuestro al
        // izquierdo (mostrar/ocultar la terminal real).
        this._btn._clickGesture?.set_required_button(Clutter.BUTTON_SECONDARY);
        this._leftClick = new Clutter.ClickGesture();
        this._leftClick.set_recognize_on_press(true);
        this._leftClick.set_required_button(Clutter.BUTTON_PRIMARY);
        this._leftClick.connect('recognize', () => {
            const [px] = global.get_pointer();
            const hit = (this._segItems ?? []).find(({seg}) => {
                const [sx] = seg.get_transformed_position();
                return px >= sx && px < sx + seg.width;
            });
            const x = hit && this._sessions.find(s => s.session === hit.session);
            this._btn.menu.close();
            if (x?.inApp)
                this._action('tab', [new GLib.Variant('s', x.tab)], ['--tab', x.tab]);
            else if (!x || !this._focusExternal(x))
                this._toggleWindow();
        });
        this._btn.add_action(this._leftClick);
        // Lado izquierdo, justo después de "Actividades": todo ese espacio es de Claude.
        Main.panel.addToStatusArea(this.uuid, this._btn, 1, 'left');

        // Cada vez que la ventana aparece: hoja pegada bajo la barra, con el ancho de
        // la extensión (del icono al reloj), siempre encima, bajando como un menú.
        // En Wayland la ventana se crea antes de que la app mande su app_id, así que
        // si aún no se sabe de quién es, esperar a que llegue.
        this._createdId = global.display.connect('window-created', (_d, w) => {
            if (isOurs(w)) {
                this._placeSheet(w);
                return;
            }
            if (w.get_wm_class())
                return;  // ya tiene nombre y no es nuestra
            const ids = [];
            const stop = () => { ids.splice(0).forEach(i => { try { w.disconnect(i); } catch {} }); };
            const check = () => {
                if (!w.get_wm_class() && !w.get_gtk_application_id())
                    return;
                const ours = isOurs(w);
                stop();
                if (ours)
                    this._placeSheet(w);
            };
            ids.push(w.connect('notify::wm-class', check));
            ids.push(w.connect('notify::gtk-application-id', check));
            ids.push(w.connect('unmanaged', stop));
        });

        // Clic fuera de la hoja (también en el escritorio o la barra, donde el foco no
        // cambia): se oculta. El botón de Claude se excluye, ya alterna él solo.
        this._sheetWin = null;
        this._stageId = global.stage.connect('captured-event', (_s, ev) => {
            const t = ev.type();
            if (t !== Clutter.EventType.BUTTON_PRESS && t !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            const w = this._sheetWin;
            if (!w || w.minimized || !w.get_compositor_private()?.visible)
                return Clutter.EVENT_PROPAGATE;
            const [px, py] = ev.get_coords();
            const r = w.get_frame_rect();
            if (px >= r.x && px < r.x + r.width && py >= r.y && py < r.y + r.height)
                return Clutter.EVENT_PROPAGATE;
            const [bx, by] = this._btn.get_transformed_position();
            if (px >= bx && px < bx + this._btn.width && py >= by && py < by + this._btn.height)
                return Clutter.EVENT_PROPAGATE;
            // Pedir cierre: la app lo convierte en ocultar (las sesiones siguen vivas).
            w.delete(global.get_current_time());
            return Clutter.EVENT_PROPAGATE;
        });

        GLib.mkdir_with_parents(SESS_DIR, 0o700);
        this._monSess = Gio.File.new_for_path(SESS_DIR).monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._monSess.connect('changed', (_m, f, other) => {
            const n = (other ?? f).get_basename();
            if (n.endsWith('.json'))
                this._queueRefresh();
        });
        this._monApp = Gio.File.new_for_path(CACHE).monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._monApp.connect('changed', (_m, f, other) => {
            if ((other ?? f).get_basename() === 'app.json' || f.get_basename() === 'app.json')
                this._queueRefresh();
        });
        // Recalcular el reparto si cambia el reloj (centro) o la pantalla.
        this._centerId = Main.panel._centerBox.connect('notify::width', () => this._queueLayout());
        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => this._queueLayout());
        this._refresh();
    }

    disable() {
        if (this._expiryId)
            GLib.source_remove(this._expiryId);
        this._expiryId = 0;
        if (this._idle)
            GLib.source_remove(this._idle);
        this._idle = 0;
        if (this._layoutIdle)
            GLib.source_remove(this._layoutIdle);
        this._layoutIdle = 0;
        this._stopSpinner();
        if (this._centerId)
            Main.panel._centerBox.disconnect(this._centerId);
        if (this._monitorsId)
            Main.layoutManager.disconnect(this._monitorsId);
        this._centerId = this._monitorsId = 0;
        if (this._stageId)
            global.stage.disconnect(this._stageId);
        this._stageId = 0;
        this._sheetWin = null;
        if (this._createdId)
            global.display.disconnect(this._createdId);
        this._createdId = 0;
        this._leftClick = null;
        this._monSess?.cancel();
        this._monApp?.cancel();
        this._monSess = this._monApp = null;
        this._btn?.destroy();
        this._btn = this._segs = null;
        this._sessSection = null;
        this._sessions = [];
    }

    // ---------- menú (clic derecho): solo sesiones y acciones ----------
    _buildMenu() {
        const menu = this._btn.menu;
        menu.box.add_style_class_name('beacon-menu');
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Sesiones'));
        this._sessSection = new PopupMenu.PopupMenuSection();
        menu.addMenuItem(this._sessSection);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('Open Claude Code terminal  (left click)', () => this._runApp([]));
        menu.addAction('New session', () => this._runApp(['--new']));
        menu.addAction('Continue last conversation', () => this._runApp(['--continue']));
        menu.connect('open-state-changed', (_m, open) => { if (open) this._render(); });
    }

    // Rectángulo de la hoja: desde el botón hasta el reloj, justo bajo la barra.
    _sheetRect(w) {
        const wa = Main.layoutManager.getWorkAreaForMonitor(w.get_monitor());
        const [bx] = this._btn.get_transformed_position();
        const clockLeft = Main.panel._centerBox.get_transformed_position()[0];
        let x = Math.round(bx);
        let width = Math.round(clockLeft - bx - 8);
        if (!(width >= SHEET_MIN_W))
            width = SHEET_MIN_W;
        x = Math.max(wa.x, Math.min(x, wa.x + wa.width - width));
        // Por debajo del panel (aunque esté oculto) + margen: si la ventana tocara la
        // zona de la barra, Hide Top Bar la escondería.
        const mon = Main.layoutManager.monitors[w.get_monitor()];
        const y = Math.max(wa.y, mon.y + Main.layoutManager.panelBox.height) + SHEET_GAP;
        const height = Math.min(SHEET_H, mon.y + mon.height - y - 16);
        return [x, y, width, height];
    }

    _placeSheet(w) {
        this._sheetWin = w;
        const uid = w.connect('unmanaged', () => {
            w.disconnect(uid);
            if (this._sheetWin === w)
                this._sheetWin = null;
        });
        const actor = w.get_compositor_private();
        // Invisible hasta colocarla, para que no se vea un instante en el centro.
        if (actor)
            actor.opacity = 0;
        const apply = () => {
            const [x, y, width, height] = this._sheetRect(w);
            w.make_above();
            w.move_resize_frame(true, x, y, width, height);
            return [x, y, width, height];
        };
        let done = false;
        const reveal = () => {
            if (done)
                return;
            done = true;
            apply();
            Main.activateWindow(w);
            const a = w.get_compositor_private();
            if (!a)
                return;
            a.set_pivot_point(0.5, 0);
            a.scale_y = 0.92;
            a.ease({opacity: 255, scale_y: 1, duration: ANIM_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            // GTK a veces reajusta su tamaño tras el primer frame: reimponer un rato.
            let n = 0;
            const sid = w.connect('size-changed', () => {
                const r = w.get_frame_rect();
                const [x, y, width, height2] = this._sheetRect(w);
                if (r.x !== x || r.y !== y || r.width !== width || r.height !== height2)
                    w.move_resize_frame(true, x, y, width, height2);
                if (++n > 6)
                    w.disconnect(sid);
            });
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
                try { w.disconnect(sid); } catch {}
                return GLib.SOURCE_REMOVE;
            });
        };
        if (actor) {
            const fid = actor.connect('first-frame', () => { actor.disconnect(fid); reveal(); });
        }
        const sh = w.connect('shown', () => { w.disconnect(sh); apply(); });
        // Red de seguridad por si 'first-frame' no llega.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            try { reveal(); } catch (e) { logError(e, 'beacon'); }
            return GLib.SOURCE_REMOVE;
        });
    }

    _runApp(args, close = true) {
        if (close)
            this._btn.menu.close();
        try {
            Gio.Subprocess.new(['gjs', '-m', `${this.path}/app.js`, ...args], Gio.SubprocessFlags.NONE);
        } catch (e) {
            logError(e, 'beacon');
        }
    }

    // Sesión de fuera de la app (otra terminal, Claude Desktop, VS Code…): sube por
    // los procesos padre desde el pid de claude hasta el primero que tenga ventana
    // y la trae al frente. Devuelve false si no la encuentra.
    _focusExternal(s) {
        if (!s.pid)
            return false;
        const byPid = new Map();
        for (const a of global.get_window_actors()) {
            const w = a.meta_window;
            const p = w?.get_pid();
            if (p > 0 && !isOurs(w) && !byPid.has(p))
                byPid.set(p, w);
        }
        // Al llegar a gnome-shell (o systemd) ya no hay ventana propia de la sesión.
        const shell = new Gio.Credentials().get_unix_pid();
        let pid = s.pid;
        for (let n = 0; pid > 1 && pid !== shell && n < 32; n++) {
            const w = byPid.get(pid);
            if (w) {
                this._btn.menu.close();
                Main.activateWindow(w);
                return true;
            }
            try {
                const [, data] = GLib.file_get_contents(`/proc/${pid}/stat`);
                const st = dec.decode(data);
                pid = parseInt(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
            } catch {
                return false;
            }
        }
        return false;
    }

    _toggleWindow() {
        this._action('toggle', [], []);
    }

    // Activa una acción de la app por D-Bus; si no está corriendo, la lanza.
    _action(name, params, fallbackArgs) {
        Gio.DBus.session.call(APP_ID, '/io/github/proale9710/Beacon', 'org.gtk.Actions', 'Activate',
            new GLib.Variant('(sava{sv})', [name, params, {}]), null,
            Gio.DBusCallFlags.NO_AUTO_START, -1, null, (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch {
                    this._runApp(fallbackArgs);
                }
            });
    }

    // ---------- estado ----------
    _queueRefresh() {
        if (this._idle)
            return;
        this._idle = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
            this._idle = 0;
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    _loadSessions() {
        const out = [];
        const now = Date.now() / 1000;
        let en;
        try {
            en = Gio.File.new_for_path(SESS_DIR).enumerate_children('standard::name', 0, null);
        } catch {
            return out;
        }
        for (let i = en.next_file(null); i; i = en.next_file(null)) {
            const name = i.get_name();
            if (!name.endsWith('.json'))
                continue;
            const path = GLib.build_filenamev([SESS_DIR, name]);
            const s = readJson(path);
            if (!s)
                continue;
            const age = now - (s.ts ?? 0);
            const inApp = s.tab && this._app?.tabs?.includes(s.tab);
            if (age > MAX_AGE || (s.tab && !inApp && age > 60)) {
                // vieja, o era de una pestaña que ya se cerró
                try { GLib.unlink(path); } catch {}
                continue;
            }
            if (s.state === 'working' && age > STALE_WORKING)
                s.state = 'done';
            s.inApp = !!inApp;
            out.push(s);
        }
        en.close(null);
        return out.sort((a, b) => b.ts - a.ts);
    }

    // Prioridad: pestaña activa de la app esperando > cualquiera esperando > pestaña activa > más reciente.
    _pickSession() {
        const ss = this._sessions;
        const active = ss.find(s => s.tab && s.tab === this._app?.active);
        return ss.find(s => s.state === 'waiting' && s === active) ??
            ss.find(s => s.state === 'waiting') ??
            (active && (active.state === 'working' || !ss.some(s => s.state === 'working')) ? active : null) ??
            ss.find(s => s.state === 'working') ?? ss[0] ?? null;
    }

    _refresh() {
        this._app = readJson(APP_FILE);
        this._sessions = this._loadSessions();
        this._shownSession = this._pickSession()?.session ?? null;

        this._drawSegments();
        this._render();
        this._scheduleExpiry();
    }

    // Sin eventos de archivo, una sesión 'working' que murió seguiría girando para
    // siempre: refrescar justo cuando la primera pase a colgada o caduque.
    _scheduleExpiry() {
        if (this._expiryId)
            GLib.source_remove(this._expiryId);
        this._expiryId = 0;
        const now = Date.now() / 1000;
        const due = this._sessions.map(s => (s.ts ?? 0) + (s.state === 'working' ? STALE_WORKING : MAX_AGE));
        if (!due.length)
            return;
        const secs = Math.max(1, Math.ceil(Math.min(...due) - now) + 1);
        this._expiryId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, secs, () => {
            this._expiryId = 0;
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    _segText(x) {
        if (x.state === 'waiting')
            return x.activity || 'Necesita tu respuesta';
        if (x.state === 'working')
            return x.text ? `${x.text} · ${x.activity || 'Thinking…'}` : (x.activity || 'Thinking…');
        return x.text || 'Done';
    }

    _drawSegments() {
        this._segs.destroy_all_children();
        this._spinners = [];
        this._segItems = [];
        // Orden estable (por inicio de sesión) para que no salten de sitio.
        // Si no caben todas, se quedan antes las que esperan, luego las que trabajan,
        // luego las más recientes; y se muestran en ese orden estable.
        const rank = {waiting: 0, working: 1};
        const keep = [...this._sessions]
            .sort((a, b) => (rank[a.state] ?? 2) - (rank[b.state] ?? 2) || b.ts - a.ts)
            .slice(0, MAX_SEGS);
        const list = keep.sort((a, b) => (a.started ?? a.ts) - (b.started ?? b.ts));
        const hidden = this._sessions.length - list.length;
        if (!list.length) {
            this._segs.add_child(new St.Label({text: 'Claude', style_class: 'beacon-seg-label beacon-idle',
                y_align: Clutter.ActorAlign.CENTER}));
            this._syncSpinner();
            return;
        }
        list.forEach((x, i) => {
            if (i)
                this._segs.add_child(new St.Label({text: '│', style_class: 'beacon-sep', y_align: Clutter.ActorAlign.CENTER}));
            const seg = new St.BoxLayout({style_class: 'beacon-seg', reactive: true, y_align: Clutter.ActorAlign.CENTER});
            if (x.session === this._shownSession && list.length > 1)
                seg.add_style_class_name('beacon-seg-current');
            const p = x.progress;
            if (p) {
                const bar = new St.Widget({style_class: 'beacon-bar', y_align: Clutter.ActorAlign.CENTER});
                const fill = new St.Widget({style_class: 'beacon-fill'});
                fill.width = Math.round(BAR_W * Math.min(1, p[0] / p[1]));
                bar.add_child(fill);
                seg.add_child(bar);
            }
            const working = x.state === 'working';
            if (working) {
                const spin = new St.Label({text: SPIN[this._spinFrame % SPIN.length],
                    style_class: 'beacon-spin', y_align: Clutter.ActorAlign.CENTER});
                seg.add_child(spin);
                this._spinners.push(spin);
            }
            const lbl = new St.Label({text: (working ? '' : ICON[x.state] ?? '') + this._segText(x),
                style_class: `beacon-seg-label beacon-${x.state}`, y_align: Clutter.ActorAlign.CENTER});
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            seg.add_child(lbl);
            this._segs.add_child(seg);
            this._segItems.push({seg, lbl, session: x.session});
        });
        // Sesiones que no caben: un "+N" (están en el menú del clic derecho).
        if (hidden > 0)
            this._segs.add_child(new St.Label({text: `+${hidden}`, style_class: 'beacon-sep',
                y_align: Clutter.ActorAlign.CENTER}));
        this._layoutSegments();
        this._queueLayout();  // otra pasada cuando el panel ya haya colocado el botón
        this._syncSpinner();
    }

    // Ancho libre desde el inicio de los segmentos hasta el reloj (centrado).
    _availWidth() {
        const mon = Main.layoutManager.primaryMonitor;
        const monX = mon?.x ?? 0, monW = mon?.width ?? 1600;
        let [sx] = this._segs.get_transformed_position();
        sx -= monX;
        if (!(sx > 0))  // aún sin colocar: Actividades + icono de Claude
            sx = (Main.panel._leftBox.get_first_child()?.width ?? 100) + 40;
        // Lo que haya a nuestra derecha en la caja izquierda (otras extensiones).
        let after = 0;
        for (let c = this._btn.container.get_next_sibling(); c; c = c.get_next_sibling())
            after += c.visible ? c.width : 0;
        const clockLeft = monW / 2 - Main.panel._centerBox.width / 2;
        return Math.max(150, Math.floor(clockLeft - sx - after - 24));
    }

    // Una sesión: todo el ancho. Varias: partes iguales, y lo que una no usa
    // (texto corto) se reparte entre las demás.
    _layoutSegments() {
        const items = this._segItems ?? [];
        if (!items.length || !this._segs)
            return;
        let rem = this._availWidth();
        // Separadores y huecos entre segmentos.
        const seps = this._segs.get_children().filter(c => !items.some(it => it.seg === c));
        for (const s of seps)
            rem -= s.get_preferred_width(-1)[1];
        rem -= (this._segs.get_n_children() - 1) * SEP_GAP;
        // Lo fijo de cada segmento (padding, barra, spinner) y lo que pide su texto.
        const needs = items.map(({seg, lbl}) => {
            lbl.style = null;
            const segW = seg.get_preferred_width(-1)[1];
            const lblW = lbl.get_preferred_width(-1)[1];
            rem -= segW - lblW;
            return lblW;
        });
        const order = needs.map((n, i) => i).sort((a, b) => needs[a] - needs[b]);
        let left = order.length;
        for (const i of order) {
            const give = Math.min(needs[i], Math.floor(Math.max(0, rem) / left));
            items[i].lbl.style = `max-width: ${Math.max(40, give)}px;`;
            rem -= give;
            left--;
        }
    }

    _queueLayout() {
        if (this._layoutIdle)
            return;
        this._layoutIdle = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
            this._layoutIdle = 0;
            this._layoutSegments();
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncSpinner() {
        if (!this._spinners.length) {
            this._stopSpinner();
            return;
        }
        if (this._spinId)
            return;
        this._spinId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SPIN_MS, () => {
            this._spinFrame = (this._spinFrame + 1) % SPIN.length;
            for (const s of this._spinners)
                s.text = SPIN[this._spinFrame];
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopSpinner() {
        if (this._spinId)
            GLib.source_remove(this._spinId);
        this._spinId = 0;
        this._spinners = [];
    }

    _render() {
        if (!this._sessSection)
            return;
        const s = this._pickSession();
        this._sessSection.removeAll();
        if (!this._sessions.length) {
            const it = new PopupMenu.PopupMenuItem('No sessions', {reactive: false});
            this._sessSection.addMenuItem(it);
        }
        for (const x of this._sessions.slice(0, 8)) {
            const where = GLib.path_get_basename(x.cwd ?? '~');
            const what = x.state === 'done' ? (x.text || 'Done') : (x.activity || x.text || '');
            const label = `${ICON[x.state] ?? ''}${where} — ${what}${x.inApp ? '' : '  (other window)'}`;
            const it = new PopupMenu.PopupMenuItem(label);
            it.label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            it.label.add_style_class_name(`beacon-${x.state}`);
            if (x.session === s?.session)
                it.setOrnament(PopupMenu.Ornament.DOT);
            it.connect('activate', () => {
                if (x.inApp)
                    this._runApp(['--tab', x.tab]);
                else if (!this._focusExternal(x))
                    this._runApp([]);
            });
            this._sessSection.addMenuItem(it);
        }
    }
}
