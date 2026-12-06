import json
import os
import platform
import queue
import subprocess
import sys
import threading
import time
import traceback
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

from server import Proxy, fixture_handler, serving


RESULTS = Path('results')
BUILD = Path('target/release')
if platform.system() == 'Darwin':
    BUILD = BUILD / 'Cloud Webview Trial.app/Contents/MacOS'
EXE = (BUILD / ('cloud-webview-trial.exe' if os.name == 'nt' else 'cloud-webview-trial')).resolve()
BROWSER_TARGET = 'https://example.com'


class App:
    def __init__(self, page, profile, proxy=None, store=None, strip=False, browser_probe=None):
        profile = (RESULTS.parent / '.deps' / profile).resolve()
        profile.mkdir(parents=True, exist_ok=True)
        env = dict(os.environ, TRIAL_PAGE=page, TRIAL_PROFILE=str(profile))
        if proxy:
            env['TRIAL_PROXY'] = proxy
        if store:
            env['TRIAL_STORE'] = store
        if strip:
            env['TRIAL_ICON_STRIP'] = '1'
        if browser_probe:
            env['TRIAL_BROWSER_PROBE'] = browser_probe + '/'
        self.started = time.monotonic()
        self.events = []
        self.incoming = queue.Queue()
        self.child = subprocess.Popen([str(EXE)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      text=True, encoding='utf-8', errors='replace', env=env)
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()

    def read(self):
        with self.child.stdout as pipe:
            for line in pipe:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                self.incoming.put(dict(event, ms=round((time.monotonic() - self.started) * 1000)))

    def send(self, command):
        self.child.stdin.write(command + '\n')
        self.child.stdin.flush()

    def mark(self):
        self.drain()
        return len(self.events)

    def drain(self):
        while not self.incoming.empty():
            self.events.append(self.incoming.get_nowait())

    def find(self, kind, predicate=lambda _: True, after=0):
        self.drain()
        return next((event for event in self.events[after:]
                     if event['kind'] == kind and predicate(event['data'])), None)

    def wait(self, kind, predicate=lambda _: True, *, after=0, seconds=6):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            event = self.find(kind, predicate, after)
            if event:
                return event
            if self.child.poll() is not None:
                raise RuntimeError(f'app exited with code {self.child.returncode} awaiting {kind}')
            time.sleep(0.05)
        blocked = self.find('navigation_decision', lambda d: not d['allowed'], after)
        detail = f'; blocked navigation: {blocked["data"]["target"]}' if blocked else ''
        raise RuntimeError(f'timed out awaiting {kind}; last observation: {self.last(kind)}{detail}')

    def last(self, kind):
        self.drain()
        return next((event['data'] for event in reversed(self.events) if event['kind'] == kind), None)

    def log_failure(self, error):
        self.drain()
        last = {event['kind']: event for event in self.events}
        print(f'{error}; last probe state: {json.dumps(last, ensure_ascii=True)}', file=sys.stderr, flush=True)

    def __enter__(self):
        return self

    def __exit__(self, _error_type, error, _traceback):
        if error is not None:
            self.log_failure(error)
        try:
            self.send('quit')
            self.child.wait(timeout=12)
        except (OSError, subprocess.TimeoutExpired):
            self.child.kill()
            self.child.wait()
        finally:
            self.child.stdin.close()
            self.reader.join(timeout=1)


def outcome(check, failure, **evidence):
    return {'status': 'pass' if check else 'fail', 'reason': None if check else failure, **evidence}


def unavailable(reason):
    return {'status': 'not_measured', 'reason': reason}


def capture_permission():
    if platform.system() != 'Darwin':
        return None
    import ctypes
    from ctypes.util import find_library

    try:
        preflight = ctypes.CDLL(find_library('CoreGraphics')).CGPreflightScreenCaptureAccess
        preflight.restype = ctypes.c_bool
        return bool(preflight())
    except Exception:
        return None


def webview_snapshots(name, result, app):
    captures = {}
    for pane in ('local', 'site'):
        path = RESULTS / f'{name}-{pane}.png'
        app.send(f'snapshot {path}')
        captures[pane] = path
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline and not all(path.exists() for path in captures.values()):
        time.sleep(0.05)
    result['screenshots'][name]['webviewSnapshots'] = {pane: path.name for pane, path in captures.items() if path.exists()}


def capture(name, result, app=None, marker=None):
    from io import BytesIO
    from PIL import ImageCms, ImageGrab

    path = RESULTS / (name + '.png')
    try:
        time.sleep(0.25)
        image = ImageGrab.grab()
        if image.info.get('icc_profile'):
            image = ImageCms.profileToProfile(image, BytesIO(image.info['icc_profile']),
                                              ImageCms.createProfile('sRGB'), outputMode='RGB')
        else:
            image = image.convert('RGB')
        image.save(path)
        result['screenshots'][name] = {'file': path.name, 'width': image.width, 'height': image.height, 'source': 'desktop'}
        if marker is None or color_box(image, marker):
            return image
        result['screenshots'][name]['reason'] = 'desktop capture did not contain the trial marker'
    except Exception as error:
        result['screenshots'][name] = unavailable(str(error))
    if app and platform.system() == 'Darwin':
        try:
            webview_snapshots(name, result, app)
            if result['screenshots'][name]['webviewSnapshots']:
                result['screenshots'][name]['source'] = 'WKWebView.takeSnapshot'
        except Exception as error:
            app.log_failure(error)
    return None


def captured_desktop(name):
    from PIL import Image

    with Image.open(RESULTS / f'{name}.png') as image:
        return image.convert('RGB')


def color_box(image, rgb):
    from PIL import ImageChops
    from PIL.Image import new

    difference = ImageChops.difference(image, new('RGB', image.size, rgb))
    red, green, blue = difference.split()
    maximum = ImageChops.lighter(ImageChops.lighter(red, green), blue)
    return maximum.point(lambda value: 255 if value < 12 else 0).getbbox()


def center(box):
    x1, y1, x2, y2 = box
    return (x1 + x2) / 2, (y1 + y2) / 2


def view_size(state):
    return [state['width'], state['height']]


def marker_geometry(image, geometry, site):
    local = color_box(image, (0, 70, 255))
    origin = color_box(image, (255, 0, 95))
    corner = color_box(image, (0, 164, 129))
    if not local or not origin or not corner:
        raise RuntimeError('the pane edge markers are missing from the desktop capture')
    pixels_per_unit = (origin[2] - origin[0]) / 10
    left, top = center(origin)
    right, bottom = center(corner)
    local_left, local_top = center(local)
    gutter = [site['width'] - site['clientWidth'], site['height'] - site['clientHeight']]
    estimated = [round((left - local_left) / pixels_per_unit), round((top - local_top) / pixels_per_unit),
                 round((right - left) / pixels_per_unit + 24 + gutter[0]),
                 round((bottom - top) / pixels_per_unit + 24 + gutter[1])]
    expected = [360, 0, round(geometry['logicalWidth'] - 360), round(geometry['logicalHeight'])]
    return estimated, expected


def resize(app, result, initial, initial_image):
    initial_site = app.last('site')
    mark = app.mark()
    app.send('resize')
    resized = app.wait('geometry', lambda d: d['logicalWidth'] > initial['logicalWidth'] + 30, after=mark)['data']
    app.send('site-bounds')
    image = capture('resize', result, app, (0, 70, 255))
    native_bounds = app.last('site_bounds')
    local = app.last('local')
    site = app.last('site')
    dom_match = all(abs(pane['height'] - resized['logicalHeight']) <= 2 for pane in [site, local])
    dom_match = dom_match and abs(local['width'] - resized['logicalWidth']) <= 2 and abs(site['width'] - (resized['logicalWidth'] - 360)) <= 2
    evidence = {'initial': initial, 'resized': resized, 'localViewport': view_size(local), 'siteViewport': view_size(site),
                'nativeSiteBounds': native_bounds,
                'initialSiteScrollbarPx': initial_site['width'] - initial_site['clientWidth'],
                'siteScrollbarPx': site['width'] - site['clientWidth']}
    if platform.system() == 'Linux' and abs(site['width'] - resized['logicalWidth']) <= 2 and not dom_match:
        return outcome(False, 'pinned Tauri GTK integration stacked the panes instead of applying child bounds',
                       attribution='Tauri/Wry GtkBox layout', **evidence)
    if image is None:
        return unavailable('resized desktop capture unavailable') | evidence
    try:
        observed, expected = marker_geometry(image, resized, site)
        before, original = marker_geometry(initial_image, initial, initial_site)
    except RuntimeError as error:
        return (unavailable(str(error)) if dom_match else outcome(False, str(error))) | evidence
    size_match = all(abs(a - b) <= 8 for pair in [(observed, expected), (before, original)] for a, b in zip(*pair))
    return outcome(size_match and dom_match, 'visual or DOM viewport does not fit the resized window',
                   initialVisualSiteBounds=before, visualSiteBounds=observed, expectedVisualSiteBounds=expected,
                   **evidence)


class X11Input:
    @staticmethod
    def command(*args):
        return subprocess.check_output(['xdotool', *map(str, args)], text=True, timeout=10).strip()

    def size(self):
        return tuple(map(int, self.command('getdisplaygeometry').split()))

    def position(self):
        location = self.command('getmouselocation', '--shell').splitlines()
        return tuple(int(value.split('=')[1]) for value in location[:2])

    def moveTo(self, x, y):
        self.command('mousemove', x, y)

    def click(self, x, y):
        self.command('mousemove', x, y, 'click', 1)

    def write(self, text, interval=0):
        self.command('type', '--delay', round(interval * 1000), text)

    def press(self, name):
        self.command('key', {'tab': 'Tab', 'backspace': 'BackSpace'}[name])

    def scroll(self, steps):
        self.command('click', '--repeat', abs(steps), 4 if steps > 0 else 5)

    def dragTo(self, x, y, duration, button):
        start_x, start_y = self.position()
        self.command('mousedown', 1)
        try:
            for step in range(1, 13):
                self.moveTo(round(start_x + (x - start_x) * step / 12), round(start_y + (y - start_y) * step / 12))
                time.sleep(duration / 12)
        finally:
            self.command('mouseup', 1)


class Desktop:
    def __init__(self, image):
        if platform.system() == 'Linux':
            self.input = X11Input()
        else:
            import pyautogui

            self.input = pyautogui
        self.size = tuple(self.input.size())
        self.scale = (self.size[0] / image.width, self.size[1] / image.height)

    def at(self, point):
        return tuple(round(value * scale) for value, scale in zip(point, self.scale))

    def control(self, app, image, pane, name):
        state = app.last(pane)
        x, y, width, height = state['bounds'][name]
        if width <= 0 or height <= 0:
            raise RuntimeError(f'{name} has no visible DOM bounds')
        marker_color = (0, 70, 255) if pane == 'local' else (255, 0, 95)
        anchor = color_box(image, marker_color)
        if anchor and 8 <= anchor[2] - anchor[0] <= 25 and 8 <= anchor[3] - anchor[1] <= 25:
            mx, my = center(anchor)
            sx, sy = (anchor[2] - anchor[0]) / 10, (anchor[3] - anchor[1]) / 10
            screen = self.at((mx + (x + width / 2 - 12) * sx, my + (y + height / 2 - 12) * sy))
            source = 'pane marker and DOM bounds'
        else:
            geometry = app.last('geometry')
            scale = geometry['scale']
            left = 0 if pane == 'local' else 360
            top = 0
            if pane == 'site' and platform.system() == 'Linux':
                left = 0
                top = geometry['logicalHeight'] - state['height']
            screen = self.at((geometry['x'] + (left + x + width / 2) * scale,
                              geometry['y'] + (top + y + height / 2) * scale))
            source = 'native window geometry and DOM bounds'
        return screen, [round(x + width / 2), round(y + height / 2)], source

    def click_control(self, app, image, pane, name):
        self.input.click(*self.control(app, image, pane, name)[0])


def focus(app, desktop, image):
    mark = app.mark()
    desktop.click_control(app, image, 'site', 'site-input')
    app.wait('site', lambda d: d['active'] == 'site-input', after=mark)
    desktop.input.press('tab')
    tab = app.wait('site', lambda d: d['active'] == 'tab-stop', after=mark)
    desktop.click_control(app, image, 'local', 'local-input')
    local = app.wait('local', lambda d: d['active'] == 'local-input', after=mark)
    return outcome(True, None, tabTarget=tab['data']['active'], returnTarget=local['data']['active'])


def typing(app, desktop, image):
    mark = app.mark()
    desktop.click_control(app, image, 'site', 'site-input')
    desktop.input.write('cloud', interval=0.09)
    site = app.wait('site', lambda d: d['text'] == 'cloud' and d['trustedInput'], after=mark)['data']
    desktop.click_control(app, image, 'local', 'local-input')
    desktop.input.write('local', interval=0.09)
    local = app.wait('local', lambda d: d['text'] == 'local', after=mark)['data']
    return outcome(True, None, siteText=site['text'], localText=local['text'])


def calibrate_input(app, desktop, image, result):
    app.send('focus')
    screen, css, source = desktop.control(app, image, 'local', 'local-input')
    mark = app.mark()
    detail = {'screenshot': 'input.png', 'expectedScreen': screen, 'expectedCss': css, 'coordinateSource': source,
              'screenshotSize': image.size, 'desktopSize': desktop.size}
    try:
        desktop.input.click(*screen)
        detail['observedCursorScreen'] = tuple(desktop.input.position())
        app.wait('local', lambda d: d.get('pointer', {}).get('target') == 'local-input' and
                 d['pointer']['trusted'], after=mark)
        desktop.input.write('x')
        state = app.wait('local', lambda d: d['text'] == 'x', after=mark)['data']
        desktop.input.press('backspace')
        app.wait('local', lambda d: d['text'] == '', after=mark)
    except Exception as error:
        state = app.last('local') or {}
        result['inputCalibration'] = unavailable(str(error)) | detail | {'observedLocalState': state}
        app.log_failure(error)
        return False
    result['inputCalibration'] = outcome(True, None, **detail, observedLocalState=state)
    return True


def scroll(app, desktop, image):
    mark = app.mark()
    desktop.input.moveTo(*desktop.control(app, image, 'site', 'target')[0])
    desktop.input.scroll(-5)
    state = app.wait('site', lambda d: d['scroll'] > 0, after=mark)['data']
    desktop.input.scroll(12)
    app.wait('site', lambda d: d['scroll'] == 0, after=mark)
    return outcome(True, None, scrollY=state['scroll'])


def drag(app, desktop, image):
    mark = app.mark()
    desktop.input.moveTo(*desktop.control(app, image, 'site', 'source')[0])
    desktop.input.dragTo(*desktop.control(app, image, 'site', 'target')[0], duration=1.2, button='left')
    state = app.wait('site', lambda d: d['drag'] and d['drop'] == 'trial-token', after=mark)['data']
    return outcome(True, None, trustedDrag=state['drag'], droppedText=state['drop'])


def menu(app, desktop, image, result):
    mark = app.mark()
    desktop.click_control(app, image, 'local', 'menu-button')
    app.wait('local', lambda d: d['menu'], after=mark)
    opened = capture('menu', result)
    overlay = color_box(opened, (241, 45, 158))
    edge = color_box(image, (255, 0, 95))
    if not overlay or overlay[2] < edge[0] + 55 * (edge[2] - edge[0]) / 10:
        return outcome(False, 'menu opened in the DOM but its overlap is occluded at the site boundary')
    desktop.input.click(*desktop.at((overlay[2] - 12, center(overlay)[1])))
    state = app.wait('local', lambda d: d['selected'] == 1 and not d['menu'], after=mark)['data']
    return outcome(True, None, selections=state['selected'])


def terminal(app, desktop, image):
    mark = app.mark()
    desktop.click_control(app, image, 'local', 'terminal')
    app.wait('local', lambda d: 'xterm-helper-textarea' in d['active'] and (d.get('terminalOutput') or '').strip() == '>',
             after=mark)
    desktop.input.write('term', interval=0.1)
    state = app.wait('local', lambda d: d['terminalInput'] == 'term' and d['terminalOutput'] == '> term',
                     after=mark)['data']
    return outcome(True, None, input=state['terminalInput'], output=state['terminalOutput'])


SHAPE_CHECKS = {'resize': resize, 'focus': focus, 'typing': typing, 'scroll': scroll,
                'dragAndDrop': drag, 'overlappingMenu': menu, 'terminal': terminal}


def run_check(fn, *args):
    try:
        return fn(*args)
    except Exception as error:
        args[0].log_failure(error)
        traceback.print_exc()
        return outcome(False, str(error))


def exercise_shape(result):
    checks = result['shape']
    app = None
    try:
        with serving(fixture_handler()) as fixture, App(fixture + '/', 'fixture-profile') as app:
            record_engine(app, result)
            app.wait('local', seconds=25)
            app.wait('site', seconds=25)
            initial = app.wait('geometry')['data']
            initial_image = capture('fixture', result, app, (0, 70, 255)) or captured_desktop('fixture')
            image = capture('input', result)
            if image is not None:
                desktop = Desktop(image)
                if calibrate_input(app, desktop, image, result):
                    # Test the menu last so an occluded menu cannot interfere with the other inputs.
                    for name in ['focus', 'typing', 'dragAndDrop', 'scroll', 'terminal']:
                        checks[name] = run_check(SHAPE_CHECKS[name], app, desktop, image)
                    checks['overlappingMenu'] = run_check(menu, app, desktop, image, result)
                else:
                    for name in checks.keys() - {'resize'}:
                        checks[name] = unavailable('runner input calibration failed; see inputCalibration')
            checks['resize'] = run_check(resize, app, result, initial, initial_image)
            capture('fixture-end', result)
    except Exception as error:
        traceback.print_exc()
        creation = app.find('second_view_error') if app else None
        if creation:
            checks['resize'] = outcome(False, f"could not create the second view: {creation['data']}")
        for name in checks:
            if checks[name]['status'] == 'not_measured':
                checks[name] = unavailable(str(error))
        capture('fixture-error', result)
    missing = [name for name, check in checks.items() if check['status'] == 'not_measured']
    result['missingShapeChecks'] = missing
    if missing:
        result['windowShapeRecommendation'] = 'undetermined'
    elif any(check['status'] == 'fail' for check in checks.values()):
        result['windowShapeRecommendation'] = 'single-view-navigation'
    else:
        result['windowShapeRecommendation'] = 'two-views-pass-on-this-runner'


def ready(state):
    return state.get('kind') == 'ready'


def worker(state):
    return state.get('kind') == 'worker'


def record_engine(app, result):
    if result['engine'].get('version') is None:
        result['engine'] = app.wait('engine')['data']


def start_sample(app, label, samples, result):
    page = app.wait('site', ready, seconds=32)
    local = app.find('local')
    start = app.find('navigation_started')
    sample = dict(page['data'], launchToSiteReadyMs=page['ms'], launchToLocalReadyMs=local['ms'] if local else None,
                  launchToNavigationMs=start['ms'] if start else None)
    sample.update(outcome(sample['hasVisibleContent'], 'no rendered page text detected'))
    samples[label] = sample
    marker = (35, 98, 165) if label.startswith('dashboard-') else (0, 70, 255)
    capture(label, result, app, marker)


def worker_sample(app, seconds):
    try:
        return app.wait('site', lambda d: worker(d) and d['controller'] == 'activated', seconds=seconds)['data']
    except RuntimeError as error:
        app.drain()
        states = [event['data'] for event in app.events if event['kind'] == 'site' and worker(event['data'])]
        return states[-1] if states else unavailable(str(error))


def offline(app, proxy, online):
    previous = proxy.snapshot()
    if not previous['pageTunnels']:
        return unavailable('the public page did not establish a connection through the trial proxy')
    proxy.stop_network()
    mark = app.mark()
    requested_at = time.monotonic()
    app.send('offline')
    evidence = {'onlineContentLength': online.get('contentLength')}
    try:
        page_event = app.wait('site', ready, after=mark, seconds=22)
        page = page_event['data']
        evidence['page'] = page
        evidence['reloadToReadyMs'] = page_event['ms'] - round((requested_at - app.started) * 1000)
        state = app.wait('site', worker, after=mark)['data']
        evidence['worker'] = state
    except RuntimeError as error:
        app.log_failure(error)
        if not proxy.snapshot()['deniedWhileOffline']:
            return unavailable(f'reload did not report and no network attempt was observed: {error}') | evidence
        return outcome(False, str(error), **evidence)
    has_worker = state['controller'] == 'activated'
    # A navigation timing workerStart is direct evidence; WebKit may not expose it.
    normalized = page['workerStartMs'] or 0
    if not page['hasVisibleContent'] or not has_worker:
        reason = 'network-blocked reload lacked visible content or an activated controller'
        return outcome(False, reason, **evidence)
    if normalized <= 0:
        mark = app.mark()
        app.send('offline-fetch')
        try:
            fetch = app.wait('site', lambda state: state.get('kind') == 'offline-fetch', after=mark)['data']
        except RuntimeError as error:
            return outcome(False, f'offline page rendered, but the worker proof did not report: {error}', **evidence)
        passed = fetch.get('ok') and fetch.get('bodyLength', 0) > 0
        return outcome(passed, 'offline page rendered, but a cache-bypassing worker fetch did not return content',
                       attribution='offline fetch with HTTP cache bypass', offlineFetch=fetch, **evidence)
    return outcome(True, None, **evidence)


def exercise_cloud(page, result, dashboard=False):
    proxy = Proxy(urlsplit(page).hostname)
    store = uuid4().hex[:16]
    samples = result['dashboardStartup' if dashboard else 'startup']
    with serving(proxy.handler()) as address:
        for label in ['cold', 'warm']:
            name = f'dashboard-{label}' if dashboard else label
            app = None
            try:
                with App(page, f'cloud-{store}', address, store, strip=dashboard) as app:
                    record_engine(app, result)
                    start_sample(app, name, samples, result)
                    if dashboard:
                        dashboard_sample(app, name, samples, proxy, result)
            except Exception as error:
                traceback.print_exc()
                if samples[name]['status'] == 'not_measured':
                    samples[name] = outcome(False, str(error))
                if dashboard:
                    result['serviceWorker'][label] = unavailable(str(error))
                capture(name + '-error', result)
            finally:
                if app:
                    result['navigation'][name] = navigation_trace(app)
    if dashboard:
        summarize_worker(proxy, result)


def dashboard_sample(app, name, samples, proxy, result):
    worker_results = result['serviceWorker']
    if name == 'dashboard-cold':
        worker_results['cold'] = worker_sample(app, 35)
        return
    result['capabilities'] = samples[name]['capabilities']
    worker_results['warmControlledAtReady'] = samples[name]['controllerAtReady'] == 'activated'
    worker_results['warm'] = worker_sample(app, 25)
    first_observation = app.find('site', worker)
    if first_observation:
        worker_results['warmFirstObservation'] = first_observation['data']
    if samples[name]['status'] == 'pass':
        capture('icon-strip', result, app, (35, 98, 165))
        worker_results['offline'] = offline(app, proxy, samples[name])
        capture('offline', result, app, (35, 98, 165))


def navigation_trace(app):
    app.drain()
    events = [{'ms': event['ms'], 'kind': event['kind'], **event['data']} for event in app.events
              if event['kind'] in ('navigation_decision', 'page_load')]
    final = next((event['target'] for event in reversed(events)
                  if event.get('phase') == 'finished'), None)
    document = next((event['data'].get('finalPage') for event in reversed(app.events)
                     if event['kind'] == 'site' and ready(event['data'])), None)
    return {'events': events, 'finalLoadedUrl': document or final}


def direct_worker(page, result):
    workers = result['serviceWorker']
    if workers['warm'].get('active') == 'activated':
        workers['directCloudControl'] = unavailable('proxied Cloud already activated a worker')
        return
    store = uuid4().hex[:16]
    app = None
    try:
        with App(page, f'direct-{store}', store=store, strip=True) as app:
            app.wait('site', ready, seconds=32)
            workers['directCloudControl'] = worker_sample(app, 35)
    except Exception as error:
        traceback.print_exc()
        workers['directCloudControl'] = unavailable(str(error))
    finally:
        if app:
            result['navigation']['dashboard-direct'] = navigation_trace(app)


def summarize_worker(proxy, result):
    result['serviceWorker']['proxy'] = proxy.snapshot()
    observed = [result['serviceWorker'][label] for label in ('cold', 'warm')]
    if any(state.get('supported') is False and state.get('secureContext') for state in observed):
        verdict = outcome(False, 'ServiceWorker API is unavailable in a secure context')
    elif observed[-1].get('supported') and not observed[-1]['registration']:
        verdict = unavailable('the supplied public page did not register a worker for its scope')
    else:
        offline_result = result['serviceWorker']['offline']
        verdict = {key: offline_result[key] for key in ('status', 'reason')}
    result['serviceWorker']['verdict'] = verdict


def handoff(app, desktop, image, label, event, result):
    mark = app.mark()
    control = {'link': 'outside', 'new-window': 'popup', 'window-open': 'window-open'}[label]
    desktop.click_control(app, image, 'site', control)
    try:
        native = app.wait(event, after=mark)['data']
    except RuntimeError as error:
        app.log_failure(error)
        click = (app.last('site') or {}).get('popupClick')
        if label == 'window-open' and not (click and click['trusted']):
            return unavailable('fixture did not observe a trusted click on the window.open button') | {'popupClick': click}
        return outcome(False, str(error), navigationPolicy=app.last('popup_navigation_policy'),
                       uiDelegate=app.last('popup_ui_delegate'), embeddedLoad=app.last('fixture_loaded'), popupClick=click)
    capture('browser-' + label, result)
    expected = f'{BROWSER_TARGET}/{"link" if label == "link" else "new-window"}'
    loaded = app.last('fixture_loaded')
    stayed = not loaded or loaded['url'] != expected
    return outcome(native['interceptedUrl'] == expected and stayed,
                   'URL mismatch or target loaded in the embedded view', **native,
                   navigationPolicy=app.last('popup_navigation_policy'), uiDelegate=app.last('popup_ui_delegate'),
                   embeddedLoad=loaded, popupClick=(app.last('site') or {}).get('popupClick'))


def exercise_browser(result):
    cases = {'link': 'external_link', 'new-window': 'new_window', 'window-open': 'new_window'}
    reported = result['browserHandoff']
    with serving(fixture_handler(BROWSER_TARGET)) as fixture:
        for label, event in cases.items():
            try:
                with App(fixture + '/', f'browser-{label}', browser_probe=BROWSER_TARGET) as app:
                    app.wait('site', seconds=20)
                    image = capture('before-' + label, result, app)
                    if image is None:
                        reported[label] = unavailable('link is not visible in the desktop capture')
                        continue
                    desktop = Desktop(image)
                    reported[label] = run_check(handoff, app, desktop, image, label, event, result)
            except Exception as error:
                traceback.print_exc()
                reported[label] = unavailable(str(error))


def paint_sample(sample):
    for key, source in [('firstContentfulPaintMs', 'first-contentful-paint'), ('firstPaintMs', 'first-paint'),
                        ('readinessMs', 'DOMContentLoaded + two animation frames (proxy)')]:
        if sample.get(key) is not None:
            return {'ms': sample[key], 'source': source}
    return unavailable('page did not report a paint or a readiness signal')


def main():
    RESULTS.mkdir(exist_ok=True)
    landing = os.environ['TRIAL_LANDING_PAGE']
    signed_out = os.environ['TRIAL_SIGNED_OUT_PAGE']
    result = {
        'platform': {'system': platform.system(), 'release': platform.release(), 'arch': platform.machine(),
                     'runnerImage': os.environ.get('ImageVersion')},
        'engine': unavailable('app did not report the system webview'),
        'pages': {'landing': landing, 'dashboardSignedOut': signed_out},
        'capabilities': unavailable('signed-out dashboard did not report features'),
        'iconStrip': {'appWidthCssPx': 56, 'cloudWidthCssPx': 56, 'cloudStripIsStandIn': True,
                      'capture': 'icon-strip'},
        'inputCalibration': unavailable('runner did not reach input calibration'),
        'screenCapture': {'macOSPreflightGranted': capture_permission()},
        'navigation': {},
        'shape': {name: unavailable('window did not reach the probe') for name in SHAPE_CHECKS},
        'startup': {label: unavailable('launch did not reach the probe') for label in ('cold', 'warm')},
        'dashboardStartup': {f'dashboard-{label}': unavailable('launch did not reach the probe') for label in ('cold', 'warm')},
        'serviceWorker': {label: unavailable('launch did not reach the probe') for label in ('cold', 'warm', 'offline')},
        'offlineMethod': 'Webview HTTP CONNECT proxy: close existing tunnels and deny new connections',
        'browserHandoff': {label: unavailable('window did not reach the probe') for label in ('link', 'new-window', 'window-open')},
        'screenshots': {},
    }
    try:
        if os.name == 'nt':
            import ctypes

            ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
        exercise_shape(result)
        exercise_cloud(landing, result)
        exercise_cloud(signed_out, result, dashboard=True)
        direct_worker(signed_out, result)
        exercise_browser(result)
    except (Exception, SystemExit) as error:
        traceback.print_exc()
        result['driverError'] = str(error) or type(error).__name__
        raise
    finally:
        result['paint'] = {
            'landingCold': paint_sample(result['startup']['cold']),
            'landingWarm': paint_sample(result['startup']['warm']),
            'dashboardCold': paint_sample(result['dashboardStartup']['dashboard-cold']),
            'dashboardWarm': paint_sample(result['dashboardStartup']['dashboard-warm']),
            'dashboardOffline': paint_sample(result['serviceWorker']['offline'].get('page', {})),
        }
        # Ambient job failures and actual webview failures are separate outcomes.
        (RESULTS / 'result.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
