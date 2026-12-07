import re
import subprocess
from uuid import uuid4

from surfaces import coordinates, missing


ACTIONS = {
    'open': ('openlink', 'openimage'),
    'download': ('downloadlink', 'savelinkas', 'downloadimage', 'saveimageas'),
    'search': ('searchweb', 'searchtheweb', 'searchbingfor', 'searchwith'),
}


def matching_entry(entries, action):
    for index, entry in enumerate(entries):
        candidates = [re.sub('[^a-z]', '', str(entry.get(field) or '').lower()) for field in ('name', 'label', 'action')]
        if entry.get('enabled') and any(alias in value for alias in ACTIONS[action] for value in candidates):
            offset = sum(row.get('enabled') and not row.get('separator') for row in entries[:index])
            return entry, offset
    return None


def processes(os_name):
    import csv

    if os_name == 'windows':
        rows = csv.reader(subprocess.check_output(['tasklist', '/FO', 'CSV', '/NH'], text=True, timeout=8).splitlines())
        return {(row[0], int(row[1])) for row in rows if len(row) > 1 and row[1].isdigit()}
    rows = subprocess.check_output(['ps', '-axo', 'pid=,comm='], text=True, timeout=5).splitlines()
    fields = [row.strip().split(maxsplit=1) for row in rows]
    return {(row[1].rsplit('/', 1)[-1], int(row[0])) for row in fields if len(row) == 2 and row[0].isdigit()}


def run(root, mode, origin, requests, item, App, record, capture, click, input_at, os_name, debug=False):
    def episode(kind, action=None):
        with App(root, root / ('menu-' + uuid4().hex), TRIAL_MENU='1') as app:
            app.wait('setup', seconds=20)
            app.cmd('make ' + mode)
            mark = app.cmd(f'load {origin}/menu?target={kind}')
            app.page('site', 'menu-ready', mark)
            if kind == 'selectedText':
                app.cmd('eval window.selectFixture()')
            x, y = coordinates(app)
            mark, boundary = app.drain(), len(requests)
            before_processes = processes(os_name) if action else set()
            click(app, x, y, 3)
            name = f'{mode}-menu-{kind}' + (f'-{action}' if action else '')
            if debug:
                name += '-debug-off'
            result = {'screenshot': capture(name)}
            app.drain()
            entries = next((e['data'] for e in app.events[mark:] if e['kind'] == 'context-menu'), None)
            result['entries'] = entries if entries is not None else missing('native menu entries were not delivered to the driver')
            if action and entries is not None:
                match = matching_entry(entries, action)
                if match is None:
                    result['selection'] = missing(f'no enabled top-level {action} command identified in the offered entries')
                else:
                    entry, offset = match
                    input_at('press', 'Home' if os_name == 'linux' else 'home')
                    for _ in range(offset):
                        input_at('press', 'Down' if os_name == 'linux' else 'down')
                    result['highlightBeforeSelection'] = capture(name + '-highlighted')
                    input_at('press', 'Return' if os_name == 'linux' else 'enter')
                    result['selection'] = {'targetEntry': entry, 'input': 'Home, Down by enabled row, Return',
                                           'enabledRowsAfterFirst': offset, 'after': capture(name + '-after')}
                    result['selection']['newProcesses'] = [{'name': name, 'id': pid}
                                                           for name, pid in sorted(processes(os_name) - before_processes)]
            elif action:
                result['selection'] = missing('no native menu entries to identify the command')
            input_at('press', 'Escape' if os_name == 'linux' else 'esc')
            app.drain()
            return result | {'events': app.events[mark:], 'requests': requests[boundary:]}

    steps = item['observed']
    for kind in (('plain',) if debug else ('link', 'image', 'selectedText', 'plain')):
        record(steps, kind, f'Right-click the {kind} target and capture the engine menu', lambda: episode(kind))
    if debug:
        return
    for kind, action in [('link', 'open'), ('image', 'open'), ('link', 'download'), ('image', 'download'), ('selectedText', 'search')]:
        record(steps, f'{kind}-{action}', f'Right-click {kind} and choose the offered {action} command',
               lambda: episode(kind, action))
