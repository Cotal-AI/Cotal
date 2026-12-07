import shutil
from pathlib import Path

from server import serving


def files(folder, outside=False):
    if not folder.exists():
        return {'exists': False, 'files': []}
    rows = []
    for path in folder.rglob('*'):
        if path.is_file():
            relative = path.relative_to(folder)
            rows.append({'relative': str(relative) if not outside else None, 'bytes': path.stat().st_size})
    return {'exists': True, 'files': sorted(rows, key=lambda row: (row['relative'] or '', row['bytes']))}


def defaults(root, binary, os_name):
    if os_name == 'windows':
        return {'defaultWebView2': files(Path(str(binary) + '.WebView2'))}
    if os_name == 'linux':
        return {'defaultData': files(root / 'data/webkitgtk'), 'defaultCache': files(root / 'cache/webkitgtk')}
    library = Path.home() / 'Library'
    return {f'{base}WebKit': files(library / base / 'WebKit/invalid.trial.cloud-webview', outside=True)
            for base in ('', 'Caches')}


def run(root, mode, items, App, record, os_name, executable):
    item = items['20'] = {'done': 'Relaunch an incognito child and inspect profile files', 'observed': {}}
    profile = root / ('private-' + mode)
    steps = item['observed']
    binary = executable
    if os_name == 'windows':
        binary = root / executable.name
        shutil.copy2(executable, binary)
    env = {'TRIAL_PRIVATE': '1', 'TRIAL_EXECUTABLE': str(binary)}
    if os_name == 'linux':
        env.update(XDG_DATA_HOME=str(root / 'data'), XDG_CACHE_HOME=str(root / 'cache'))
    def snapshot():
        return {'chosenFolder': files(profile)} | defaults(root, binary, os_name)

    def sample(origin, label, context, write):
        with App(root, profile, **env, **context) as app:
            try:
                app.wait('setup', seconds=20)
                app.cmd('make ' + mode)
                app.page('site', 'private-ready', app.cmd('load ' + origin + ('/private?write=1' if write else '/private')))
                mark = app.cmd('eval window.trialPrivate(' + ('true' if write else 'false') + ')')
                return app.wait('site', lambda d: d.get('event') == 'private-result', mark, seconds=12)
            finally:
                steps[label]['events'] = app.events

    with serving() as (origin, _):
        record(steps, 'before', 'List chosen and default engine folders before launch', snapshot)
        for label, write in [('write', True), ('relaunch', False)]:
            record(steps, label, 'Write fixture site data' if write else 'Read site data in a new private process',
                   lambda: sample(origin, label, {}, write))
            record(steps, label + 'Disk', 'List chosen and default engine folders after process exit', snapshot)
        if os_name == 'windows':
            record(steps, 'noContext', 'Create an incognito view without a WebContext and query its native folder',
                   lambda: sample(origin, 'noContext', {'TRIAL_NO_CONTEXT': '1'}, True))
            record(steps, 'noContextDisk', 'List the default WebView2 folder after process exit', snapshot)
