import os
import shutil
import ssl
import subprocess
import time
from pathlib import Path
from uuid import uuid4

from server import serving
from storage import certificate
from surfaces import missing, trigger


def close_once(root, mode, origin, os_name, App, record, steps):
    def observe():
        with App(root, root / ('close-once-' + mode)) as app:
            try:
                app.start(mode, origin + '/close-only')
                mark = app.cmd("eval window.report('history-length', {length:history.length})")
                history = app.page('site', 'history-length', mark)
                if history['length'] != 1:
                    return missing(f"fixture history length was {history['length']}, expected one") | {'history': history}
                mark = app.cmd('eval window.trialClose()')
                time.sleep(0.7)
                app.drain()
                result = {'history': history, 'eventsBeforeCleanup': app.events[mark:]}
                if os_name == 'windows':
                    result['child'] = app.wait('child-exists', after=app.cmd('child-exists'))
                else:
                    result['destroySignalBeforeCleanup'] = any(e['kind'] == 'native-destroy' for e in result['eventsBeforeCleanup'])
                return result
            finally:
                app.drain()
                steps['singleHistoryEntry']['events'] = app.events[:]
    record(steps, 'singleHistoryEntry', 'Call window.close with one history entry before driver cleanup', observe)


def client_certificate(root, mode, App, record, capture, steps):
    def observe():
        tls, env = certificate(root)
        tls.load_verify_locations(env['TRIAL_TLS_PEM'])
        tls.verify_mode = ssl.CERT_REQUIRED
        with serving(tls=tls) as (origin, _), App(root, root / ('client-cert-' + mode),
                **env, TRIAL_TLS_ORIGIN=origin, TRIAL_CLIENT_CERT='1') as app:
            app.wait('setup', seconds=20)
            app.cmd('make ' + mode)
            mark = app.drain()
            app.send('load ' + origin + '/surface')
            try:
                observed = app.wait('client-certificate', after=mark, seconds=8)
            except RuntimeError as error:
                observed = {'reason': str(error), 'callbackObserved': False}
            screenshot = capture(f'{mode}-client-certificate')
            app.drain()
            return {'request': observed, 'screenshot': screenshot, 'events': app.events[:]}
    record(steps, 'clientCertificate', 'Request a client certificate from the HTTPS server; provide none', observe)


def certificate_failure(root, mode, App, record, capture, steps):
    def observe():
        tls, _ = certificate(root)
        with serving(tls=tls) as (origin, _), App(root, root / ('untrusted-cert-' + mode),
                TRIAL_TLS_ORIGIN=origin) as app:
            app.wait('setup', seconds=20)
            app.cmd('make ' + mode)
            mark = app.drain()
            app.send('load ' + origin + '/surface')
            time.sleep(4)
            screenshot = capture(f'{mode}-untrusted-certificate')
            app.drain()
            return {'screenshot': screenshot, 'events': app.events[mark:]}
    record(steps, 'untrustedCertificate', 'Navigate to a self-signed fixture with no certificate exception installed', observe)


def run(root, mode, items, App, record, capture, click, input_at, os_name):
    items['32'] = {'done': 'Observe whether a script close destroys a single-entry child', 'observed': {}}
    items['34'] = {'done': 'Observe browser APIs and native choosers without selecting a target', 'observed': {}}
    steps = items['34']['observed']
    reports = []
    with serving(page_reports=reports) as (origin, _):
        if os_name in ('windows', 'linux'):
            close_once(root, mode, origin, os_name, App, record, items['32']['observed'])
        else:
            items['32']['observed'] = missing('Windows/Linux follow-up')
        def capabilities():
            with App(root, root / ('capabilities-' + mode), TRIAL_PRIVATE='1') as app:
                app.wait('setup', seconds=20)
                app.cmd('make ' + mode)
                app.page('site', 'surface-ready', app.cmd('load ' + origin + '/surface'))
                return app.page('site', 'capabilities', app.cmd('eval window.reportCapabilities()'))
        record(steps, 'availability', 'Read API types without making a credential request', capabilities)
        for action in ('share', 'directory', 'usb', 'hid', 'serial', 'bluetooth', 'airplay'):
            if action == 'airplay' and os_name != 'macos':
                steps[action] = missing('macOS-only playback picker')
                continue
            def chooser():
                boundary = len(reports)
                with App(root, root / ('chooser-' + uuid4().hex), TRIAL_PRIVATE='1') as app:
                    result = trigger(app, origin, mode, action, action, 'page', None, None,
                                     capture, click, input_at, os_name)
                    return result | {'pageBeacons': reports[boundary:], 'events': app.events[:]}
            record(steps, action, f'Trigger {action} with a trusted click; dismiss without a selection', chooser)
    client_certificate(root, mode, App, record, capture, steps)
    certificate_failure(root, mode, App, record, capture, steps)


def build_debug(exe, os_name):
    if os.environ.get('GITHUB_ACTIONS') != 'true':
        return None
    subprocess.run(['cargo', 'build'], check=True, timeout=540)
    base = Path('target/debug').resolve()
    binary = base / exe.name
    if os_name == 'macos':
        bundle = base / 'View Trial.app/Contents'
        (bundle / 'MacOS').mkdir(parents=True, exist_ok=True)
        shutil.copy2('Info.plist', bundle / 'Info.plist')
        binary = Path(shutil.copy2(binary, bundle / 'MacOS' / exe.name))
    return str(binary)


def devtools(root, mode, items, App, record, capture, click, input_at, os_name, executable):
    from menus import run as menus

    item = items['35'] = {'done': 'Capture a debug child context menu with devtools explicitly off', 'observed': {}}
    if not executable:
        item['observed'] = missing('debug trial executable was not supplied by the hosted build')
        return
    def debug_app(root, profile, **env):
        return App(root, profile, **env, TRIAL_EXECUTABLE=executable, TRIAL_DEVTOOLS_OFF='1')
    requests = []
    with serving(requests) as (origin, _):
        menus(root, mode, origin, requests, item, debug_app, record, capture, click, input_at, os_name, debug=True)
