import json
import os
import shutil
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from pathlib import Path
from uuid import uuid4

from server import serving
from storage import certificate


def inventory(folder):
    rows = []
    for path in folder.rglob('*'):
        try:
            if not path.is_symlink() and path.is_file():
                rows.append({'name': path.name, 'bytes': path.stat().st_size})
        except FileNotFoundError:
            continue
    return sorted(rows, key=lambda row: (row['name'], row['bytes']))


def remove_after_discard(folder, started):
    before = inventory(folder)
    attempts = []
    while True:
        try:
            shutil.rmtree(folder)
        except FileNotFoundError:
            if folder.exists():
                attempts.append({'ms': (time.monotonic() - started) * 1000, 'reason': 'directory changed during removal'})
                if time.monotonic() - started < 5:
                    time.sleep(0.1)
                    continue
                return {'removed': False, 'attempts': attempts, 'before': before, 'leftover': inventory(folder)}
        except OSError as error:
            attempts.append({'ms': (time.monotonic() - started) * 1000, 'winerror': getattr(error, 'winerror', None)})
            if time.monotonic() - started < 5:
                time.sleep(0.1)
                continue
            return {'removed': False, 'attempts': attempts, 'before': before, 'leftover': inventory(folder)}
        return {'removed': True, 'msFromDiscard': (time.monotonic() - started) * 1000, 'attempts': attempts,
                'before': before, 'leftover': inventory(folder)}


def open_page(app, mode, name, url):
    app.cmd(' '.join(part for part in ('make', mode, name) if part))
    app.page('site', 'private-ready', app.cmd('load ' + url))


def fixed_folder(root, mode, items, App, record, os_name):
    item = items['36'] = {'done': 'Reuse one Windows private profile directory within one app process', 'observed': {}}
    if os_name != 'windows':
        item['observed'] = {'status': 'not measurable here', 'reason': 'Windows-only WebView2 data-folder probe'}
        return
    steps = item['observed']
    with serving() as (origin, _), App(root, root / 'fixed-private-folder', TRIAL_PRIVATE='1') as app:
        item['process'] = {'name': App.process_name, 'id': app.child.pid}
        url = origin + '/private'
        for index in range(1, 12):
            delay = 2 if index == 11 else 0
            sample = {'requestedWaitMs': delay * 1000}
            marker = json.dumps(uuid4().hex)

            def cycle():
                app.wait('setup', seconds=20)
                try:
                    open_page(app, mode, '', url)
                    sample['writer'] = app.page('site', 'fixed-folder-state',
                                                app.cmd(f'eval window.trialFixedFolder(true, {marker})'))
                    boundary = app.cmd('drop')
                    app.wait('discarded', after=boundary)
                    if delay:
                        time.sleep(delay)
                    open_page(app, mode, '', url)
                    sample['reader'] = app.page('site', 'fixed-folder-state',
                                                app.cmd(f'eval window.trialFixedFolder(false, {marker})'))
                finally:
                    if app.child.poll() is None:
                        app.cmd('drop')

            entry = record(steps, str(index), 'Write, drop, recreate with the same folder, then read without writing', cycle, app)
            entry['observed'] = sample
            events = entry['events']
            discard = next((e for e in events if e['kind'] == 'discarded'), None)
            if discard and 'writer' in sample:
                following_make = next((e for e in events if e['nativeMs'] >= discard['nativeMs']
                                       and e['kind'] == 'command-start' and e['data']['name'] == 'make'), None)
                if following_make:
                    sample['dropToMakeMs'] = following_make['nativeMs'] - discard['nativeMs']


def pairs(app, folder, mode, origin, observed, record, os_name):
    app.wait('setup', seconds=20)
    executor = ThreadPoolExecutor(max_workers=2) if os_name == 'windows' else nullcontext()
    with executor as pool:
        run_pairs(app, folder, mode, origin, observed, record, pool)


def run_pairs(app, folder, mode, origin, observed, record, pool):
    for index in range(1, 11):
        def pair():
            result, pending = {}, {}
            for label, write in [('writer', True), ('reader', False)]:
                name = f'{label}-{index}'
                def read():
                    mark = app.drain()
                    app.send(f'make {mode} {name}')
                    if pool and not write and 'writer' in pending:
                        pending['writer'] = pool.submit(remove_after_discard, folder / f'writer-{index}', pending['writer'])
                    reply = app.wait('command', lambda data: data['name'] == 'make', mark)
                    if reply['error']:
                        raise RuntimeError(reply['error'])
                    url = origin + '/private-pair' + ('?write=1' if write else '')
                    app.page('site', 'private-ready', app.cmd('load ' + url))
                    return app.page('site', 'pair-cookies', app.cmd(f'eval window.trialPair({str(write).lower()})'))
                record(result, label, 'Write and read control cookies' if write else 'Read both cookies in a new private child', read, app)
                discard = record(result, label + 'Discard', 'Discard the private child',
                                 lambda: app.wait('discarded', after=app.cmd('drop')), app)
                if pool and 'observed' in discard:
                    if write:
                        pending[label] = time.monotonic()
                    else:
                        pending[label] = pool.submit(remove_after_discard, folder / name, time.monotonic())
            for label, task in pending.items():
                record(result, label + 'Folder', 'List and attempt to remove the discarded child directory', task.result)
            return result
        record(observed, str(index), 'Discard writer and make the independent reader immediately', pair, app)


def native_read(root, mode, folder, origin, env, App, observed, record):
    for scope in ('inside', 'outside'):
        def measure():
            scope_env = dict(env, TRIAL_COOKIE_CALLBACK='1') if scope == 'inside' else env
            with App(root, folder, **scope_env) as app:
                app.wait('setup', seconds=20)
                app.cmd(f'make {mode} {scope}')
                mark = app.drain()
                url = origin + '/private-native'
                if scope == 'inside':
                    app.send('load ' + url)
                else:
                    app.page('site', 'private-ready', app.cmd('load ' + url))
                    app.wait('load', lambda data: data['phase'] == 'finished' and data['url'] == url, mark, seconds=10)
                    app.send('read-cookie ' + url)
                def targeted(data):
                    return data['scope'] == scope
                try:
                    app.wait('cookie-read-start', targeted, mark, seconds=10)
                    try:
                        return app.wait('cookie-read-return', targeted, mark, seconds=10)
                    except RuntimeError as error:
                        if app.child.poll() is not None:
                            raise
                        app.child.kill()
                        app.child.wait(timeout=5)
                        return {'scope': scope, 'status': 'did not return in 10 s', 'reason': str(error)}
                finally:
                    app.drain()
                    observed[scope]['events'] = app.events
        record(observed, scope, f'Read the response cookie through Wry {scope} the page-load callback', measure)


def secure_control(root, mode, folder, origin, env, App, echoes):
    with App(root, folder, **env) as app:
        app.wait('setup', seconds=20)
        url = origin + '/private-native'
        open_page(app, mode, 'secure-control', url)
        before = len(echoes)
        mark = app.cmd('load ' + url)
        app.page('site', 'private-ready', mark)
        return {'secureCookieReceivedOnNextRequest': len(echoes) > before, 'events': app.events}


def scan(folders, marker):
    encodings = [marker.encode(encoding) for encoding in ('utf-8', 'utf-16le', 'utf-16be')]
    overlap = max(map(len, encodings)) - 1
    results = {}
    for label, root in folders.items():
        entries, errors = [], []
        scanned = 0
        def traversal_error(error):
            errors.append({'name': Path(error.filename or label).name, 'errno': error.errno})
        for directory, _, filenames in os.walk(root, onerror=traversal_error):
            for name in filenames:
                file = Path(directory) / name
                if file.is_symlink() or not file.is_file():
                    continue
                try:
                    size = file.stat().st_size
                    with file.open('rb') as stream:
                        tail = b''
                        for block in iter(lambda: stream.read(1024 * 1024), b''):
                            payload = tail + block
                            if any(value in payload for value in encodings):
                                entries.append({'name': name, 'bytes': size})
                                break
                            tail = payload[-overlap:]
                    scanned += 1
                except OSError as error:
                    errors.append({'name': name, 'errno': error.errno})
        results[label] = {'exists': root.exists(), 'scanned': scanned, 'matches': entries, 'readErrors': errors}
    return results


def marker_check(root, mode, folder, origin, marker, env, App, observed, record, os_name):
    locations = {'child': folder, 'main': root / 'local'}
    if os_name == 'linux':
        locations.update(data=root / 'data', cache=root / 'cache', config=root / 'config')
    elif os_name == 'macos':
        library = Path.home() / 'Library'
        locations.update(webkit=library / 'WebKit/invalid.trial.cloud-webview',
                         cache=library / 'Caches/invalid.trial.cloud-webview',
                         webkitCache=library / 'Caches/WebKit/invalid.trial.cloud-webview',
                         appSupport=library / 'Application Support/invalid.trial.cloud-webview')
    elif os_name == 'windows':
        for label, key in [('localAppData', 'LOCALAPPDATA'), ('roamingAppData', 'APPDATA')]:
            if os.environ.get(key):
                locations[label] = Path(os.environ[key]) / 'invalid.trial.cloud-webview'
    with App(root, folder, **env) as app:
        def write():
            app.wait('setup', seconds=20)
            open_page(app, mode, 'marker', origin + '/private-marker')
            return app.page('site', 'marker-written', app.cmd('eval window.trialMarker(' + json.dumps(marker) + ')'))
        record(observed, 'write', 'Write the marker through four browser storage APIs', write, app)
        record(observed, 'drop', 'Discard the child before scanning with the app still alive',
               lambda: app.wait('discarded', after=app.cmd('drop')), app)
        record(observed, 'afterDiscard', 'Search the trial data and cache roots', lambda: scan(locations, marker))
    record(observed, 'afterQuit', 'Search the same roots after process exit', lambda: scan(locations, marker))


def run(root, mode, items, App, record, os_name):
    marker = 'fixture-marker-' + uuid4().hex
    for item, done in [('24', 'Repeat independent private writer/reader views ten times'),
                       ('25', 'Read a single neutral __Host- cookie through Wry'),
                       ('26', 'Search private view disk locations for unique fixture data')]:
        items[item] = {'done': done, 'observed': {}}
    tls, environment = certificate(root)
    echoes = []
    with serving(tls=tls, fixture_marker=marker, cookie_echoes=echoes) as (origin, _):
        env = dict(environment, TRIAL_PRIVATE='1', TRIAL_TLS_ORIGIN=origin)
        if os_name == 'linux':
            env.update(XDG_DATA_HOME=str(root / 'data'), XDG_CACHE_HOME=str(root / 'cache'))
        folder = root / ('pairs-' + mode)
        def run_pairs():
            with App(root, folder, **env) as app:
                pairs(app, folder, mode, origin, items['24']['observed'], record, os_name)
        record(items['24'], 'run', 'Run ten writer/reader pairs', run_pairs)
        localhost = origin.replace('127.0.0.1', 'localhost')
        local_env = dict(env, TRIAL_TLS_ORIGIN=localhost)
        record(items['25']['observed'], 'secureControl', 'Check the Secure HttpOnly cookie on a second localhost request',
               lambda: secure_control(root, mode, root / ('secure-control-' + mode), localhost, local_env, App, echoes))
        record(items['25'], 'run', 'Run each native HttpOnly cookie call in its own app process',
               lambda: native_read(root, mode, root / ('native-' + mode), localhost, local_env, App, items['25']['observed'], record))
        record(items['26'], 'run', 'Run marker writes and disk searches',
               lambda: marker_check(root, mode, root / ('marker-' + mode), origin, marker, env, App,
                                    items['26']['observed'], record, os_name))
    control = items['26']['observed']['ordinaryControl'] = {}
    control_marker = 'fixture-marker-' + uuid4().hex
    with serving(tls=tls, fixture_marker=control_marker) as (origin, _):
        control_env = dict(env, TRIAL_TLS_ORIGIN=origin, TRIAL_STORE=uuid4().hex[:16])
        control_env.pop('TRIAL_PRIVATE')
        record(control, 'run', 'Run the same literal disk search with an ordinary child',
               lambda: marker_check(root, mode, root / ('ordinary-' + mode), origin, control_marker,
                                    control_env, App, control, record, os_name))
