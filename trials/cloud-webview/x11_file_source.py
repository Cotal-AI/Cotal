import sys
from pathlib import Path

import gi

gi.require_version('Gtk', '3.0')
from gi.repository import Gdk, Gtk


window = Gtk.Window(title='Fixture file source')
window.move(10, 100)
button = Gtk.Button(label='Drag fixture file')
button.drag_source_set(Gdk.ModifierType.BUTTON1_MASK, [], Gdk.DragAction.COPY)
button.drag_source_add_uri_targets()
button.connect('drag-data-get', lambda _, context, data, info, time: data.set_uris([Path(sys.argv[1]).as_uri()]))
button.connect('drag-begin', lambda *_: print('drag-begin', flush=True))
button.connect('drag-data-get', lambda *_: print('drag-data-get', flush=True))
button.connect('drag-end', lambda *_: print('drag-end', flush=True))
window.connect('destroy', Gtk.main_quit)
window.add(button)
window.set_default_size(165, 80)
window.show_all()
Gtk.main()
