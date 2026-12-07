import time
from pathlib import Path
from uuid import uuid4

from loads import wait_completion


def missing(reason):
    return {'status': 'not measurable here', 'reason': reason}


def snapshot_listing(folder):
    try:
        return [{'name': p.name if p.name.startswith('fixture') else '<other>', 'file': p.is_file()}
                for p in sorted(folder.iterdir())]
    except FileNotFoundError:
        return missing('Downloads folder does not exist on this runner')


def coordinates(app):
    script = '''(() => {
      const frame = document.querySelector('iframe');
      const button = (frame?.contentDocument ?? document).getElementById('action');
      const box = button.getBoundingClientRect();
      const outer = frame?.getBoundingClientRect();
      window.report('target', {x: box.x + box.width / 2 + (outer?.x ?? 0) + (frame?.clientLeft ?? 0),
        y: box.y + box.height / 2 + (outer?.y ?? 0) + (frame?.clientTop ?? 0)});
    })()'''
    mark = app.cmd('eval ' + ' '.join(script.split()))
    box = app.page('site', 'target', mark)
    return 360 + box['x'], box['y']


def run(root, mode, origin, items, App, record, capture, click, input_at, os_name, page_reports):
    for item, done in [('10', 'Deny permission requests'), ('11', 'Request element fullscreen'),
                       ('12', 'Trigger native engine surfaces'), ('13', 'Refuse downloads')]:
        items[item] = {'done': done, 'observed': {}}

    def episode(item, label, action, scope='page', setting=None, direct=None):
        steps = items[item]['observed']
        def observe():
            profile = root / ('surface-' + uuid4().hex)
            with App(root, profile, TRIAL_SURFACES='1') as app:
                try:
                    boundary = len(page_reports)
                    result = trigger(app, origin, mode, label, action, scope, setting, direct,
                                     capture, click, input_at, os_name)
                    return result | {'process': {'name': App.process_name, 'id': app.child.pid},
                                     'pageBeacons': page_reports[boundary:]}
                finally:
                    app.drain()
                    steps[label]['events'] = app.events
        record(steps, label, f'Trigger {action} from {scope}', observe)

    for action in ('camera', 'microphone', 'display', 'location', 'notifications', 'clipboard'):
        for scope in ('page', 'frame'):
            if action in ('camera', 'microphone'):
                items['10']['observed'][f'{action}-{scope}'] = missing('no device on this runner')
            else:
                episode('10', f'{action}-{scope}', action, scope)
    episode('11', 'enabled', 'fullscreen', setting=None if os_name == 'windows' else 'on')
    if os_name == 'windows':
        items['11']['observed']['disabled'] = missing('WebView2 exposes fullscreen state but no element fullscreen switch')
    else:
        episode('11', 'disabled', 'fullscreen', setting='off')
    for action in ('print', 'menu', 'shortcut', 'file', 'alert', 'confirm', 'prompt', 'beforeunload'):
        episode('12', action, action)
    episode('12', 'pdf', 'pdf', direct='/document.pdf')
    episode('12', 'basic-auth', 'basic-auth', direct='/challenge')
    if os_name == 'macos':
        episode('12', 'link-preview', 'preview')
        items['12']['observed']['force-click'] = missing('physical trackpad unavailable; context-click screenshot records available preview surface')
    downloads = Path.home() / 'Downloads'
    if os_name == 'linux':
        downloads = root / 'Downloads'
        downloads.mkdir(exist_ok=True)
    items['13']['observed']['before'] = snapshot_listing(downloads)
    for action in ('attachment', 'blob', 'frameDownload'):
        episode('13', action, action)
    items['13']['observed']['after'] = snapshot_listing(downloads)


def trigger(app, origin, mode, label, action, scope, setting, direct, capture, click, input_at, os_name):
    app.wait('setup', seconds=20)
    app.page('local', 'ready')
    geometry = app.wait('geometry')
    mark = app.cmd("local (() => { const e=document.getElementById('local-input'); window.report('local-target',e.getBoundingClientRect().toJSON()); })()")
    box = app.page('local', 'local-target', mark)
    app.cmd('make ' + mode)
    if setting:
        app.cmd('fullscreen ' + setting)
    if action == 'preview':
        app.cmd('preview')
    target = direct or f'/surface?action={action}' + ('&frame=1' if scope == 'frame' else '')
    click_mark = app.drain()
    if direct:
        app.send('load ' + origin + target)
    else:
        mark = app.cmd('load ' + origin + target)
        app.wait('site', lambda d: d['event'] == 'surface-ready' and d['scope'] == scope, mark)
        x, y = coordinates(app)
        click_mark = app.drain()
        click(app, x, y, 3 if action in ('menu', 'preview', 'dragRegion') else 1)
        if action == 'shortcut':
            if os_name == 'linux':
                input_at('press', 'ctrl+p')
            else:
                input_at('hotkey', 'command' if os_name == 'macos' else 'ctrl', 'p')
    result = {'screenshot': capture(f'{mode}-{label}')}
    mark = app.drain()
    if os_name == 'linux' and action in ('file', 'beforeunload'):
        expected = 'run-file-chooser' if action == 'file' else 'script-dialog'
        signal = next((e for e in app.events[click_mark:mark] if e['kind'] == 'native-surface'
                       and e['data']['signal'] == expected), None)
        result['nativeSurfaceBeforeLocalClick'] = signal if signal else missing(f'{expected} was not observed before the local click')
    try:
        click(app, box['x'] + box['width'] / 2, box['y'] + box['height'] / 2, geometry=geometry)
        result['localWhileOpen'] = app.wait('local', lambda d: d.get('event') == 'click' and d.get('trusted'),
                                            mark, seconds=1.5)
    except RuntimeError as error:
        result['localWhileOpen'] = {'localClickReport': None, 'reason': str(error)}
    result['localStripRespondedBeforeDismissal'] = result['localWhileOpen'].get('trusted') is True
    input_at('press', 'Escape' if os_name == 'linux' else 'esc')
    time.sleep(0.5)
    if action in ('print', 'menu', 'shortcut', 'file', 'alert', 'confirm', 'prompt', 'beforeunload', 'pdf', 'basic-auth', 'preview'):
        after = app.drain()
        click(app, box['x'] + box['width'] / 2, box['y'] + box['height'] / 2, geometry=geometry)
        try:
            result['localAfterDismissalAttempt'] = app.wait('local', lambda d: d.get('event') == 'click' and d.get('trusted'),
                                                             after, seconds=1.5)
        except RuntimeError as error:
            result['localAfterDismissalAttempt'] = {'localClickReport': None, 'reason': str(error)}
    if os_name == 'windows' and action == 'attachment':
        result['navigationCompletion'] = wait_completion(app, click_mark, '/attachment', 30)
    app.drain()
    result['pageReports'] = [e['data'] for e in app.events if e['kind'] == 'site' and e['data'].get('action') == action]
    result['permissionEvents'] = [e['data'] for e in app.events if e['kind'] == 'permission']
    return result
