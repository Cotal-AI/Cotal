import json
import os
import platform
import queue
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from uuid import uuid4

from server import serving


SYSTEM = platform.system()
OS = {'Darwin': 'macos', 'Windows': 'windows', 'Linux': 'linux'}[SYSTEM]
BUILD = Path('target/release')
if OS == 'macos':
    BUILD /= 'View Trial.app/Contents/MacOS'
EXE = (BUILD / ('cloud-webview-trial.exe' if OS == 'windows' else 'cloud-webview-trial')).resolve()
RESULTS = Path('results')


class App:
    process_name = EXE.name

    def __init__(self, root, profile, **env):
        self.started = time.monotonic()
        self.events = []
        self.incoming = queue.Queue()
        if OS == 'linux':
            config = root / 'config'
            config.mkdir(exist_ok=True)
            (config / 'user-dirs.dirs').write_text(f'XDG_DOWNLOAD_DIR="{root / "Downloads"}"\n', encoding='utf-8')
            env['XDG_CONFIG_HOME'] = str(config)
        binary = env.pop('TRIAL_EXECUTABLE', str(EXE))
        self.child = subprocess.Popen([binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      text=True, encoding='utf-8', errors='replace',
                                      env=dict(os.environ, TRIAL_ROOT=str(root), TRIAL_PROFILE=str(profile),
                                               TMPDIR=str(root), TMP=str(root), TEMP=str(root), **env))
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()

    def read(self):
        with self.child.stdout as pipe:
            for line in pipe:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                self.incoming.put(dict(event, receivedMs=round((time.monotonic() - self.started) * 1000, 3)))

    def drain(self):
        while not self.incoming.empty():
            self.events.append(self.incoming.get_nowait())
        return len(self.events)

    def wait(self, kind, predicate=lambda _: True, after=0, seconds=6):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.drain()
            for event in self.events[after:]:
                if event['kind'] == kind and predicate(event['data']):
                    return event['data']
            if self.child.poll() is not None:
                raise RuntimeError(f'app exited with code {self.child.returncode} awaiting {kind}')
            time.sleep(0.025)
        raise RuntimeError(f'timed out awaiting {kind}')

    def send(self, line):
        self.child.stdin.write(line + '\n')
        self.child.stdin.flush()

    def cmd(self, line):
        mark = self.drain()
        self.send(line)
        reply = self.wait('command', lambda data: data['name'] == line.split()[0], mark)
        if reply['error']:
            raise RuntimeError(reply['error'])
        return mark

    def page(self, pane, event, after=0, **fields):
        return self.wait(pane, lambda d: d['event'] == event and all(d.get(k) == v for k, v in fields.items()), after)

    def state(self, pane):
        mark = self.cmd(('local' if pane == 'local' else 'eval') + " window.report('state', window.state())")
        return self.page(pane, 'state', mark)

    def start(self, mode, url):
        self.wait('setup', seconds=20)
        self.cmd('make ' + mode)
        mark = self.cmd('load ' + url)
        self.page('site', 'globals', mark)
        return mark

    def __enter__(self):
        return self

    def __exit__(self, *_):
        try:
            if self.child.poll() is None:
                self.send('quit')
                self.child.wait(timeout=8)
        except (OSError, subprocess.TimeoutExpired):
            self.child.kill()
            self.child.wait()
        finally:
            self.child.stdin.close()
            self.reader.join(timeout=2)
            self.drain()


def record(steps, name, done, action, app=None):
    entry = steps[name] = {'done': done}
    mark = app.drain() if app else 0
    at = time.monotonic()
    try:
        observed = action()
        if observed is not None:
            entry['observed'] = observed
    except Exception as error:
        entry['failure'] = f'{type(error).__name__}: {error}'
    finally:
        entry['durationMs'] = round((time.monotonic() - at) * 1000, 3)
        if app:
            app.drain()
            entry['events'] = app.events[mark:]
    return entry


def unavailable(reason):
    return {'status': 'not measurable here', 'reason': reason}


def capture(name):
    from PIL import ImageGrab
    try:
        time.sleep(0.25)
        image = ImageGrab.grab()
        file = name + '.png'
        image.save(RESULTS / file)
        return {'file': file, 'size': image.size, 'source': 'desktop'}
    except (OSError, RuntimeError) as error:
        return unavailable(str(error))


def input_at(name, *args):
    if OS != 'linux':
        import pyautogui
        return getattr(pyautogui, name)(*args)
    if name == 'scroll':
        command = ('click', '--repeat', abs(args[0]), 5 if args[0] < 0 else 4)
    else:
        command = {'click': ('mousemove', *args, 'click', 1),
                   'write': ('type', *args), 'press': ('key', *args)}[name]
    subprocess.run(['xdotool', *map(str, command)], check=True, timeout=5)


def click(app, pane):
    click_point(app, 100 if pane == 'local' else 420, 68)
    return app.state(pane)


def click_point(app, x, y, button=1, geometry=None):
    g = geometry
    if g is None:
        mark = app.cmd('geometry')
        g = app.wait('geometry', after=mark)
    # AppKit window geometry is physical; pyautogui's macOS coordinates are points.
    unit = g['scale'] if OS == 'macos' else 1
    px, py = round((g['x'] + x * g['scale']) / unit), round((g['y'] + y * g['scale']) / unit)
    if button == 1:
        input_at('click', px, py)
    elif OS == 'linux':
        subprocess.run(['xdotool', 'mousemove', str(px), str(py), 'click', '3'], check=True, timeout=5)
    else:
        input_at('rightClick', px, py)


def click_button(app, element):
    script = f"window.report('box', document.getElementById({json.dumps(element)}).getBoundingClientRect().toJSON())"
    mark = app.cmd('eval ' + script)
    box = app.page('site', 'box', mark)
    click_point(app, 360 + box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)


def resize(app, width):
    mark = app.cmd(f'resize {width}')
    g = app.wait('geometry', lambda d: abs(d['logicalWidth'] - width) < 2, mark)
    time.sleep(0.25)
    return {'window': g, 'local': app.state('local')}


def focus(app):
    states = []
    for pane, text in [('local', 'left'), ('site', 'right'), ('local', 'return')]:
        states.append({'afterClick': click(app, pane)})
        input_at('write', text)
        states[-1]['afterTyping'] = app.state(pane)
        for reverse in (False, True):
            click(app, pane)
            for _ in range(4):
                if OS == 'linux':
                    input_at('press', 'shift+Tab' if reverse else 'Tab')
                elif reverse:
                    input_at('hotkey', 'shift', 'tab')
                else:
                    input_at('press', 'tab')
                panes = [app.state('local'), app.state('site')]
                states.append({'key': 'Shift+Tab' if reverse else 'Tab', 'afterTab': panes})
                if panes[0 if pane == 'site' else 1]['hasFocus']:
                    break
    return states


def windows_focus_bridge(root, mode, items):
    steps = items['22'] = {'done': 'Observe Tab crossing with both MoveFocusRequested handlers installed', 'observed': {}}
    with serving() as (origin, _), App(root, root / 'focus-bridge', TRIAL_FOCUS_BRIDGE='1') as app:
        app.start(mode, origin + '/')
        for pane, reverse in [('local', False), ('site', False), ('local', True), ('site', True)]:
            other = 'site' if pane == 'local' else 'local'
            key = 'Shift+Tab' if reverse else 'Tab'
            boundary = {'local': ('local-input', 'local-edge'), 'site': ('site-input', 'blank')}[pane][not reverse]
            def cross():
                click(app, pane)
                command = 'local' if pane == 'local' else 'eval'
                app.cmd(f"{command} document.getElementById('{boundary}').focus()")
                before = app.state(pane)
                if reverse:
                    input_at('hotkey', 'shift', 'tab')
                else:
                    input_at('press', 'tab')
                after = {side: app.state(side) for side in (pane, other)}
                return {'before': before, 'after': after, 'crossed': before['hasFocus'] and after[other]['hasFocus']}
            record(steps['observed'], f'{pane}-{key}', f'Focus {boundary} then send {key}', cross, app)


def hide_show(app):
    def visibility(expected):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            state = app.wait('inventory', after=app.cmd('inventory'))
            if state['mainVisible'] == expected:
                return state
            time.sleep(0.05)
        return state
    app.cmd('close')
    before = visibility(False)
    app.cmd('show')
    return {'closed': before, 'reopened': visibility(True),
            'traySelection': unavailable('driver invokes the reopen action without selecting the OS tray menu')}


def x11_drop(app, root):
    fixture = root / 'fixture-drop.txt'
    fixture.write_text('fixture\n', encoding='utf-8')
    g = app.wait('geometry', after=app.cmd('geometry'))
    source = subprocess.Popen(['/usr/bin/python3', 'x11_file_source.py', str(fixture)], stdout=subprocess.PIPE, text=True)
    source_events = []
    reader = threading.Thread(target=lambda: source_events.extend(line.strip() for line in source.stdout), daemon=True)
    reader.start()
    try:
        def xdotool(*args):
            return subprocess.check_output(['xdotool', *map(str, args)], text=True, timeout=5).strip()
        window = xdotool('search', '--sync', '--onlyvisible', '--pid', source.pid).splitlines()[0]
        xdotool('mousemove', '--window', window, 70, 40, 'mousedown', 1)
        try:
            xdotool('mousemove_relative', '--', 32, 0, 'sleep', 0.2)
            mark = app.drain()
            xdotool('mousemove', int(g['x'] + 405), int(g['y'] + 147), 'sleep', 0.25,
                    'mousemove', int(g['x'] + 470), int(g['y'] + 150), 'sleep', 0.6)
        finally:
            xdotool('mouseup', 1)
        return drop_evidence(app, mark, source_events)
    finally:
        source.terminate()
        source.wait(timeout=5)
        reader.join(timeout=1)
        source.stdout.close()


def windows_drop(app, root):
    import pyautogui

    fixture = root / 'fixture-drop.txt'
    fixture.write_text('fixture\n', encoding='utf-8')
    g = app.wait('geometry', after=app.cmd('geometry'))
    source = subprocess.Popen(['powershell.exe', '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass',
                               '-File', 'windows_file_source.ps1', str(fixture)], stdout=subprocess.PIPE, text=True)
    ready = queue.Queue()
    source_events = []
    def read_source():
        ready.put(source.stdout.readline().strip())
        source_events.extend(line.strip() for line in source.stdout)
    reader = threading.Thread(target=read_source, daemon=True)
    reader.start()
    try:
        if ready.get(timeout=8) != 'ready':
            raise RuntimeError('native file drag source did not open')
        mark = app.drain()
        pyautogui.moveTo(75, 156)
        pyautogui.dragTo(round(g['x'] + 470 * g['scale']), round(g['y'] + 150 * g['scale']),
                         duration=1, button='left')
        return drop_evidence(app, mark, source_events)
    finally:
        source.terminate()
        source.wait(timeout=5)
        reader.join(timeout=1)
        source.stdout.close()


def drop_evidence(app, mark, source_events):
    try:
        drop = app.wait('site', lambda d: d.get('event') == 'file-drop', mark, seconds=2)
        result = {'drop': drop}
    except RuntimeError:
        app.drain()
        entered = any(e['kind'] == 'site' and e['data'].get('event') == 'file-drag-enter' for e in app.events[mark:])
        if not source_events:
            reason = 'native source did not report starting a file drag'
        elif not entered:
            reason = 'native source started the drag; child reported no drag-enter or drop'
        else:
            reason = 'child reported drag-enter but no drop within 2 seconds of release'
        result = {'drop': None, 'reason': reason, 'dragEnterObserved': entered}
    return result | {'sourceEvents': list(source_events)}


def shape(app, origin, mode, items, root):
    record(items, '1', f'Build {mode} child and read page globals from document title',
           lambda: app.page('site', 'globals', app.start(mode, origin + '/')), app)
    record(items, '2', 'List framework windows and views and read main visibility',
           lambda: app.wait('inventory', after=app.cmd('inventory')), app)
    parts = items['3'] = {'done': 'Observe adjacent panes with 56 CSS px local strip',
                          'observed': {'initial': capture(f'{mode}-initial')}}
    steps = parts['observed']
    record(steps, 'resize', 'Resize parent, sample both viewports',
           lambda: resize(app, 970) | {'site': app.state('site'), 'capture': capture(f'{mode}-resized')}, app)
    record(steps, 'focus', 'Click, type and Tab in each pane', lambda: focus(app), app)
    def scroll():
        before = click(app, 'site')
        input_at('scroll', -5)
        time.sleep(0.35)
        return {'before': before, 'after': app.state('site')}
    record(steps, 'scroll', 'Send wheel down over child', scroll, app)
    record(steps, 'closeReopen', 'Close the main window, then invoke its reopen action', lambda: hide_show(app), app)
    if OS == 'linux':
        record(steps, 'fileDrop', 'Drag a fixture file URI from a separate GTK window with X11 pointer input',
               lambda: x11_drop(app, root), app)
    elif OS == 'windows':
        record(steps, 'fileDrop', 'Drag a fixture file from a native WinForms file-drop source with pointer input',
               lambda: windows_drop(app, root), app)
    else:
        steps['fileDrop'] = unavailable('no native file drag source in this hosted driver for this OS')
    steps['displayScale'] = unavailable('no second display with a different scale or scale control in this driver')


def cycles(app, origin, items):
    for mode in ('direct', 'nested'):
        red = False
        for cycle in range(10):
            evidence = {}
            def measure():
                app.start(mode, origin + '/')
                before = app.state('local')
                app.cmd('drop')
                width = 930 + 25 * cycle + (100 if mode == 'nested' else 0)
                evidence.update(before=before, resized=resize(app, width), clicked=click(app, 'local'))
                evidence['requestedWidth'] = width
                return evidence
            entry = record(items, f'{mode}-{cycle+1}', 'Make, discard, resize parent and click local input', measure, app)
            if 'observed' in entry:
                red |= (abs(evidence['resized']['local']['width'] - evidence['requestedWidth']) > 2
                        or evidence['clicked']['active'] != 'local-input' or not evidence['clicked']['hasFocus'])
        if mode == 'direct' and not red:
            items['nested'] = unavailable('no direct cycle observed a local viewport or focus mismatch')
            break


def paint(root, mode, result):
    samples = result['observed'] = {}
    profile = root / ('paint-' + mode)
    store = uuid4().hex[:16]
    with serving() as (origin, offline):
        def paint_observation(app, mark):
            observation = dict(app.page('site', 'paint', mark))
            if not any(item['name'] == 'first-paint' for item in observation['entries']):
                observation['firstPaint'] = unavailable('engine did not report a first-paint Paint Timing entry; second animation frame recorded separately')
            return observation
        for label in ('cold', 'warm'):
            with App(root, profile, TRIAL_STORE=store) as app:
                entry = record(samples, label, f'New process, {label} profile, load loopback paint fixture',
                               lambda: paint_observation(app, app.start(mode, origin + '/paint')), app)
                entry['process'] = {'name': EXE.name, 'id': app.child.pid}
                if label == 'warm':
                    record(samples, 'worker', 'Wait for service worker controller',
                           lambda: app.page('site', 'worker'), app)
                    def reload_offline():
                        offline()
                        mark = app.cmd('eval location.reload()')
                        return paint_observation(app, mark)
                    record(samples, 'offline', 'Stop the fixture listener and reload in the warm view', reload_offline, app)


def run(root, result):
    modes = ('direct', 'gtk') if OS == 'linux' else ('direct',)
    for mode in modes:
        items = result['modes'][mode] = {}
        def observe_shape():
            with serving() as (origin, _), App(root, root / mode) as app:
                shape(app, origin, mode, items, root)
                if OS == 'windows':
                    items['4'] = {'done': 'Ten direct make/discard cycles without Tauri unstable; nested only on an observed mismatch', 'observed': {}}
                    cycles(app, origin, items['4']['observed'])
                else:
                    items['4'] = unavailable('Windows-only probe')
                return {'events': app.events, 'process': {'name': EXE.name, 'id': app.child.pid}}
        record(items, 'shape', 'Run child shape probes', observe_shape)
        items['E'] = {'done': 'Report paint timing from cold, warm and offline trials'}
        record(items, 'timing', 'Run isolated paint probes', lambda: paint(root, mode, items['E']))
        write_results(result)

    for mode in modes:
        items = result['modes'][mode]
        def observe_loads():
            import loads

            requests = items['serverRequests'] = []
            reports = items['loadPageBeacons'] = []
            with serving(requests, page_reports=reports) as (origin, _), serving(requests) as (other, _), App(root, root / f'loads-{mode}') as app:
                app.start(mode, origin + '/')
                loads.run(app, origin, other, requests, items, record, click_button, reports, OS)
                return {'events': app.events, 'process': {'name': EXE.name, 'id': app.child.pid}}
        record(items, 'loads', 'Run navigation and ended-address fixtures', observe_loads)
        write_results(result)
        def observe_surfaces():
            import surfaces

            requests = []
            reports = []
            with serving(requests, page_reports=reports) as (origin, _):
                surfaces.run(root, mode, origin, items, App, record, capture, click_point, input_at, OS, reports)
            return {'requests': requests}
        record(items, 'surfaces', 'Run permissions and native UI fixtures', observe_surfaces)
        write_results(result)
        def observe_storage():
            import storage

            storage.run(root, mode, items, App, record, OS)
        record(items, 'storage', 'Run persistence, secure-cookie and user-agent fixtures', observe_storage)
        write_results(result)
        def observe_menus():
            import menus

            item = items['19'] = {'done': 'Observe default engine right-click commands and activation', 'observed': {}}
            requests = []
            with serving(requests) as (origin, _):
                menus.run(root, mode, origin, requests, item, App, record, capture, click_point, input_at, OS)
        record(items, 'menus', 'Run native context menu fixtures', observe_menus)
        write_results(result)
        def observe_private():
            import private_view

            private_view.run(root, mode, items, App, record, OS, EXE)
        record(items, 'privateView', 'Run private profile persistence and default-folder probes', observe_private)
        write_results(result)
        def observe_new_views():
            import new_views

            new_views.run(root, mode, items, App, record)
        record(items, 'newViews', 'Run ten make/load/drop cycles', observe_new_views)
        write_results(result)
        if OS == 'windows':
            record(items, 'focusBridge', 'Run Windows keyboard focus crossing', lambda: windows_focus_bridge(root, mode, items))
        else:
            items['22'] = unavailable('WebView2 controller focus bridge is Windows-only')
        write_results(result)
        def observe_refusals():
            import refusals

            item = items['23'] = {'done': 'Observe engine refusals with settings switched off', 'observed': {}}
            requests, reports = [], []
            with serving(requests, page_reports=reports) as (origin, _):
                refusals.run(root, mode, origin, item, App, record, capture, click_point, input_at, OS, reports)
            return {'requests': requests}
        record(items, 'refusals', 'Run native refusal fixtures', observe_refusals)
        write_results(result)
        def observe_private_isolation():
            import private_isolation

            record(items, 'fixedPrivateFolder', 'Run the same-process fixed-folder private probe',
                   lambda: private_isolation.fixed_folder(root, mode, items, App, record, OS))
            write_results(result)
            private_isolation.run(root, mode, items, App, record, OS)
        record(items, 'privateIsolation', 'Run private child isolation, native reads, and marker scans', observe_private_isolation)
        write_results(result)
        def observe_extra_surfaces():
            import extra_surfaces

            extra_surfaces.run(root, mode, items, App, record, capture, click_point, input_at, OS)
        record(items, 'extraSurfaces', 'Run single-entry close and chooser fixtures', observe_extra_surfaces)
        write_results(result)
    import extra_surfaces

    executable = None
    def build_debug_trial():
        nonlocal executable
        executable = extra_surfaces.build_debug(EXE, OS)
    record(result, 'debugBuild', 'Build a separate hosted trial binary with Rust debug assertions enabled', build_debug_trial)
    for mode in modes:
        items = result['modes'][mode]
        record(items, 'debugMenu', 'Inspect the default menu with child devtools explicitly off',
               lambda: extra_surfaces.devtools(root, mode, items, App, record, capture, click_point, input_at, OS, executable))
        write_results(result)


def write_results(result):
    pending = RESULTS / 'results.pending'
    pending.write_text(json.dumps(result, indent=2), encoding='utf-8')
    pending.replace(RESULTS / f'results-{OS}.json')


if __name__ == '__main__':
    RESULTS.mkdir(exist_ok=True)
    result = {'platform': OS, 'modes': {}, 'limits': {
        'screenReader': unavailable('no screen reader probe on hosted runners'),
        'trackpadForceClick': unavailable('no physical trackpad on hosted runners'),
        'wayland': unavailable('Linux jobs use Xvfb/X11, no Wayland on real hardware'),
    }}
    with tempfile.TemporaryDirectory(prefix='view-trial-', dir=os.environ['RUNNER_TEMP'], ignore_cleanup_errors=True) as directory:
        root = Path(directory)
        record(result, 'driver', 'Run hosted fixture', lambda: run(root, result))
        write_results(result)
