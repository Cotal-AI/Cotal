import json
import os
import platform
import queue
import subprocess
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

from server import Fixture, Proxy, serving


RESULTS = Path('results')
BUILD = Path('target/release')
if platform.system() == 'Darwin':
    BUILD = BUILD / 'Cloud Webview Trial.app/Contents/MacOS'
EXE = (BUILD / ('cloud-webview-trial.exe' if os.name == 'nt' else 'cloud-webview-trial')).resolve()


class App:
    def __init__(self, page, profile, proxy=None, store=None):
        profile = (RESULTS.parent / '.deps' / profile).resolve()
        profile.mkdir(parents=True, exist_ok=True)
        env = dict(os.environ, TRIAL_PAGE=page, TRIAL_PROFILE=str(profile))
        if proxy:
            env['TRIAL_PROXY'] = proxy
        if store:
            env['TRIAL_STORE'] = store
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
            if self.find('navigation_blocked', after=after) and kind == 'site':
                raise RuntimeError('navigation redirected away from the specified public page')
            time.sleep(0.05)
        raise RuntimeError(f'timed out awaiting {kind}')

    def __enter__(self):
        return self

    def __exit__(self, *_):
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


def capture(name, result):
    from PIL import ImageGrab

    path = RESULTS / (name + '.png')
    try:
        time.sleep(0.25)
        image = ImageGrab.grab().convert('RGB')
        image.save(path)
        result['screenshots'][name] = {'file': path.name, 'width': image.width, 'height': image.height}
        return image
    except Exception as error:
        result['screenshots'][name] = unavailable(str(error))
        return None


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


def marker_geometry(image, geometry):
    local = color_box(image, (0, 70, 255))
    origin = color_box(image, (255, 0, 95))
    corner = color_box(image, (0, 164, 129))
    if not local or not origin or not corner:
        raise RuntimeError('the pane edge markers are missing from the desktop capture')
    pixels_per_unit = (origin[2] - origin[0]) / 10
    left, top = center(origin)
    right, bottom = center(corner)
    local_left, local_top = center(local)
    estimated = [round((left - local_left) / pixels_per_unit), round((top - local_top) / pixels_per_unit),
                 round((right - left) / pixels_per_unit + 24), round((bottom - top) / pixels_per_unit + 24)]
    expected = [360, 0, round(geometry['logicalWidth'] - 360), round(geometry['logicalHeight'])]
    return estimated, expected


def resize(app, result, initial, initial_image):
    mark = app.mark()
    app.send('resize')
    resized = app.wait('geometry', lambda d: d['logicalWidth'] > initial['logicalWidth'] + 30, after=mark)['data']
    local = app.wait('local', lambda d: abs(d['width'] - resized['logicalWidth']) <= 2, after=mark)['data']
    site = app.wait('site', lambda d: abs(d['width'] - (resized['logicalWidth'] - 360)) <= 2, after=mark)['data']
    observed, expected = marker_geometry(capture('resize', result), resized)
    before, original = marker_geometry(initial_image, initial)
    size_match = all(abs(a - b) <= 8 for pair in [(observed, expected), (before, original)] for a, b in zip(*pair))
    heights_match = all(abs(pane['height'] - resized['logicalHeight']) <= 2 for pane in [site, local])
    return outcome(size_match and heights_match, 'visual or DOM viewport does not fit the resized window',
                   initial=initial, resized=resized, localViewport=view_size(local), siteViewport=view_size(site),
                   initialVisualSiteBounds=before, visualSiteBounds=observed)


class Desktop:
    def __init__(self, image):
        import pyautogui

        self.input = pyautogui
        width, height = pyautogui.size()
        self.scale = (width / image.width, height / image.height)

    def at(self, point):
        return tuple(round(value * scale) for value, scale in zip(point, self.scale))

    def click_color(self, image, color):
        box = color_box(image, color)
        if not box:
            raise RuntimeError(f'control color {color} is missing from desktop capture')
        self.input.click(*self.at(center(box)))


def focus(app, desktop, image):
    mark = app.mark()
    desktop.click_color(image, (112, 211, 248))
    app.wait('site', lambda d: d['active'] == 'site-input', after=mark)
    desktop.input.press('tab')
    tab = app.wait('site', lambda d: d['active'] == 'tab-stop', after=mark)
    desktop.click_color(image, (250, 180, 111))
    local = app.wait('local', lambda d: d['active'] == 'local-input', after=mark)
    return outcome(True, None, tabTarget=tab['data']['active'], returnTarget=local['data']['active'])


def typing(app, desktop, image):
    mark = app.mark()
    desktop.click_color(image, (112, 211, 248))
    desktop.input.write('cloud', interval=0.09)
    site = app.wait('site', lambda d: d['text'] == 'cloud' and d['trustedInput'], after=mark)['data']
    desktop.click_color(image, (250, 180, 111))
    desktop.input.write('local', interval=0.09)
    local = app.wait('local', lambda d: d['text'] == 'local', after=mark)['data']
    return outcome(True, None, siteText=site['text'], localText=local['text'])


def calibrate_input(app, desktop, image):
    mark = app.mark()
    desktop.click_color(image, (250, 180, 111))
    try:
        desktop.input.write('x')
        app.wait('local', lambda d: d['text'] == 'x', after=mark)
        desktop.input.press('backspace')
        app.wait('local', lambda d: d['text'] == '', after=mark)
    except RuntimeError as error:
        raise RuntimeError('runner input calibration failed in the local pane') from error


def scroll(app, desktop, image):
    box = color_box(image, (183, 137, 245))
    mark = app.mark()
    desktop.input.moveTo(*desktop.at(center(box)))
    desktop.input.scroll(-5)
    state = app.wait('site', lambda d: d['scroll'] > 0, after=mark)['data']
    desktop.input.scroll(12)
    app.wait('site', lambda d: d['scroll'] == 0, after=mark)
    return outcome(True, None, scrollY=state['scroll'])


def drag(app, desktop, image):
    source = color_box(image, (241, 211, 87))
    target = color_box(image, (183, 137, 245))
    mark = app.mark()
    desktop.input.moveTo(*desktop.at(center(source)))
    desktop.input.dragTo(*desktop.at(center(target)), duration=1.2, button='left')
    state = app.wait('site', lambda d: d['drag'] and d['drop'] == 'trial-token', after=mark)['data']
    return outcome(True, None, trustedDrag=state['drag'], droppedText=state['drop'])


def menu(app, desktop, image, result):
    mark = app.mark()
    desktop.click_color(image, (155, 225, 84))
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
    desktop.click_color(image, (24, 37, 46))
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
        return outcome(False, str(error))


def exercise_shape(result):
    checks = result['shape']
    app = None
    try:
        with serving(Fixture) as fixture, App(fixture + '/', 'fixture-profile') as app:
            app.wait('local', seconds=25)
            app.wait('site', seconds=25)
            initial = app.wait('geometry')['data']
            initial_image = capture('fixture', result)
            if initial_image is None:
                raise RuntimeError('desktop capture unavailable; input coordinates cannot be calibrated')
            if not color_box(initial_image, (250, 180, 111)):
                raise RuntimeError('local input is not visible; desktop capture/input could not be calibrated')
            checks['resize'] = run_check(resize, app, result, initial, initial_image)
            image = capture('input', result)
            if image is None:
                raise RuntimeError('could not capture resized desktop for input')
            desktop = Desktop(image)
            calibrate_input(app, desktop, image)
            # Test the menu last so an occluded menu cannot interfere with the other input cases.
            for name in ['focus', 'typing', 'dragAndDrop', 'scroll', 'terminal']:
                checks[name] = run_check(SHAPE_CHECKS[name], app, desktop, image)
            checks['overlappingMenu'] = run_check(menu, app, desktop, image, result)
            capture('fixture-end', result)
    except Exception as error:
        creation = app.find('second_view_error') if app else None
        if creation:
            checks['resize'] = outcome(False, f"could not create the second view: {creation['data']}")
        for name in checks:
            if checks[name]['status'] == 'not_measured':
                checks[name] = unavailable(str(error))
        capture('fixture-error', result)
    statuses = [check['status'] for check in checks.values()]
    result['windowShapeRecommendation'] = (
        'single-view-navigation' if 'fail' in statuses else
        'two-views-pass-on-this-runner' if all(status == 'pass' for status in statuses) else 'inconclusive'
    )


def ready(state):
    return state.get('kind') == 'ready'


def worker(state):
    return state.get('kind') == 'worker'


def start_sample(app, label, result):
    page = app.wait('site', ready, seconds=32)
    local = app.find('local')
    start = app.find('navigation_started')
    sample = dict(page['data'], launchToSiteReadyMs=page['ms'], launchToLocalReadyMs=local['ms'] if local else None,
                  launchToNavigationMs=start['ms'] if start else None)
    sample.update(outcome(sample['hasVisibleContent'], 'no rendered page text detected'))
    result['startup'][label] = sample
    capture(label, result)


def worker_sample(app, seconds):
    try:
        return app.wait('site', lambda d: worker(d) and d['controller'] == 'activated', seconds=seconds)['data']
    except RuntimeError as error:
        app.drain()
        states = [event['data'] for event in app.events if event['kind'] == 'site' and worker(event['data'])]
        return states[-1] if states else unavailable(str(error))


def offline(app, proxy, online, result):
    previous = proxy.snapshot()
    if not previous['pageTunnels']:
        return unavailable('the public page did not establish a connection through the trial proxy')
    proxy.stop_network()
    mark = app.mark()
    app.send('offline')
    try:
        page = app.wait('site', ready, after=mark, seconds=22)['data']
        state = app.wait('site', worker, after=mark)['data']
    except RuntimeError as error:
        if not proxy.snapshot()['deniedWhileOffline']:
            return unavailable(f'reload did not report and no network attempt was observed: {error}')
        return outcome(False, str(error))
    has_worker = state['controller'] == 'activated'
    # A navigation timing workerStart is direct evidence; WebKit may not expose it.
    normalized = page['workerStartMs'] or 0
    if not page['hasVisibleContent'] or not has_worker:
        reason = 'network-blocked reload lacked visible content or an activated controller'
        return outcome(False, reason, page=page, worker=state)
    if normalized <= 0:
        return unavailable('visible content and control persisted; no navigation workerStart to attribute the reload') | {
            'page': page, 'worker': state, 'onlineContentLength': online.get('contentLength'),
        }
    return outcome(True, None, page=page, worker=state, onlineContentLength=online.get('contentLength'))


def exercise_cloud(page, result):
    proxy = Proxy(urlsplit(page).hostname)
    store = uuid4().hex[:16]
    with serving(proxy.handler()) as address:
        for label in ['cold', 'warm']:
            try:
                with App(page, f'cloud-{store}', address, store) as app:
                    start_sample(app, label, result)
                    result['serviceWorker'][label] = worker_sample(app, 14 if label == 'cold' else 8)
                    if label == 'warm' and result['startup'][label]['status'] == 'pass':
                        result['serviceWorker']['offline'] = offline(app, proxy, result['startup'][label], result)
                        capture('offline', result)
            except Exception as error:
                if result['startup'][label]['status'] == 'not_measured':
                    result['startup'][label] = outcome(False, str(error))
                result['serviceWorker'][label] = unavailable(str(error))
                capture(label + '-error', result)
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


def public_page():
    page = os.environ.get('PUBLIC_PAGE', '').strip()
    url = urlsplit(page)
    if (url.scheme != 'https' or not url.hostname or url.username
            or url.password or url.query or url.fragment or url.port not in {None, 443}):
        raise ValueError('public_page must be a public Cloud HTTPS URL without credentials, query or fragment')
    return page


def main():
    RESULTS.mkdir(exist_ok=True)
    result = {
        'platform': {'system': platform.system(), 'release': platform.release(), 'arch': platform.machine(),
                     'runnerImage': os.environ.get('ImageVersion')},
        'shape': {name: unavailable('window did not reach the probe') for name in SHAPE_CHECKS},
        'startup': {label: unavailable('launch did not reach the probe') for label in ('cold', 'warm')},
        'serviceWorker': {label: unavailable('launch did not reach the probe') for label in ('cold', 'warm', 'offline')},
        'screenshots': {},
    }
    try:
        if os.name == 'nt':
            import ctypes

            ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
        exercise_shape(result)
        result['publicPage'] = public_page()
        exercise_cloud(result['publicPage'], result)
    except Exception as error:
        result['driverError'] = str(error)
    finally:
        # Ambient job failures and actual webview failures are separate outcomes.
        (RESULTS / 'result.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
