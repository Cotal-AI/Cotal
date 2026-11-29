import json
import subprocess
import sys
import time
from http.client import HTTPConnection
from urllib.parse import urlsplit

import pyatspi


def descendants(element):
    yield element
    for child in element:
        if child is not None:
            yield from descendants(child)


def attributes(element):
    return dict(item.split(':', 1) for item in element.getAttributes() if ':' in item)


def editable(element):
    try:
        return element.queryEditableText()
    except NotImplementedError:
        return None


def type_into_entry(app, node, target, value):
    # WebKit can expose URL inputs as focused entries without EditableText.
    xdotool = '/usr/bin/xdotool'
    windows = subprocess.check_output([
        xdotool, 'search', '--all', '--onlyvisible', '--pid', str(app.get_process_id()), '--name', '^Cotal$',
    ], text=True).split()
    assert len(windows) == 1, 'Expected one visible X11 Cotal window.'
    subprocess.run([xdotool, 'windowfocus', '--sync', windows[0]], check=True)
    assert node.getState().contains(pyatspi.STATE_FOCUSED), f'The {target} entry is not focused.'
    subprocess.run([xdotool, 'key', '--clearmodifiers', 'ctrl+a'], check=True)
    subprocess.run([xdotool, 'type', '--clearmodifiers', '--', value], check=True)


def main():
    operation, *args = sys.argv[1:]
    if operation == 'open':
        url = urlsplit(args[0])
        if url.scheme != 'http' or url.hostname != '127.0.0.1' or url.path not in ('/approve', '/machines'):
            return
        connection = HTTPConnection(url.hostname, url.port, timeout=10)
        try:
            connection.request('GET', url.path)
            assert connection.getresponse().status == 200, 'The loopback page did not answer.'
        finally:
            connection.close()
        return
    apps = [node for node in pyatspi.Registry.getDesktop(0) if node.name in ('cotal-desktop', 'Cotal')]
    if operation == 'describe':
        print(json.dumps({'visible': any(window.getState().contains(pyatspi.STATE_SHOWING) for app in apps for window in app)}))
        return
    assert len(apps) == 1, 'Expected one installed Cotal application.'
    target, *values = args
    labels = {
        'other-host': 'Use another Cotal host', 'provider': 'Cotal host sign-in URL',
        'login': 'Continue in browser', 'dashboard': 'Open dashboard', 'details': 'Details',
    }
    available = [node for node in descendants(apps[0]) if node.getState().contains(pyatspi.STATE_SHOWING)]
    if operation == 'fill':
        available = [node for node in available if node.getRole() == pyatspi.ROLE_ENTRY or editable(node)]
    matches = [node for node in available if attributes(node).get('id') == target]
    if not matches and target in labels:
        matches = [node for node in available if node.name == labels[target]]
    if operation == 'visible':
        assert len(matches) <= 1, f'Expected at most one visible {target} control; found {len(matches)}.'
        print(json.dumps(bool(matches)))
        return
    assert len(matches) == 1, f'Expected one visible {target} control; found {len(matches)}.'
    node = matches[0]
    if operation == 'click':
        action = node.queryAction()
        choices = [i for i in range(action.nActions) if action.getName(i) in ('click', 'press', 'activate')]
        assert choices and action.doAction(choices[0]), f'Could not activate {target}.'
        print('true')
    elif operation == 'fill':
        entry = editable(node)
        if entry is not None:
            assert entry.setTextContents(values[0]), f'Could not enter {target}.'
        else:
            type_into_entry(apps[0], node, target, values[0])
        for _ in range(20):
            if node.queryText().getText(0, -1) == values[0]:
                break
            time.sleep(0.05)
        else:
            raise AssertionError(f'The {target} entry did not retain the expected text.')
        print('true')
    elif operation == 'text':
        print(json.dumps(node.queryText().getText(0, -1)))
    else:
        raise ValueError('Unsupported desktop accessibility operation.')


if __name__ == '__main__':
    main()
