use gtk::prelude::*;
use serde::Deserialize;
use std::{cell::Cell, rc::Rc, sync::Arc};
use tauri::{State, WebviewWindow};
use tokio::sync::{oneshot, Mutex, OwnedMutexGuard};

#[derive(Default)]
pub(crate) struct TextEntry(Arc<Mutex<()>>);

type Reply = oneshot::Sender<Result<Option<String>, String>>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Field {
    HostUrl,
    ComputerName,
}

#[tauri::command]
pub(crate) async fn edit_desktop_text(
    window: WebviewWindow,
    editor: State<'_, TextEntry>,
    field: Field,
    value: String,
) -> Result<Option<String>, String> {
    if window.label() != "main" || value.contains('\0') {
        return Err("The desktop text editor received an invalid request.".into());
    }
    let active = editor
        .0
        .clone()
        .try_lock_owned()
        .map_err(|_| "A text editor is already open.")?;
    let (reply, result) = oneshot::channel();
    let parent = window.clone();
    window
        .run_on_main_thread(move || match parent.gtk_window() {
            Ok(parent) if parent.is_visible() => show(&parent, field, &value, reply, active),
            _ => {
                let _ = reply.send(Err("The desktop window is unavailable.".into()));
            }
        })
        .map_err(|_| "The desktop text editor could not open.")?;
    result
        .await
        .map_err(|_| "The desktop text editor closed without a reply.")?
}

fn show(
    parent: &gtk::ApplicationWindow,
    field: Field,
    value: &str,
    reply: Reply,
    active: OwnedMutexGuard<()>,
) {
    let (title, name, accept, purpose) = match field {
        Field::HostUrl => (
            "Use another Cotal host",
            "Cotal host sign-in URL",
            "Use URL",
            gtk::InputPurpose::Url,
        ),
        Field::ComputerName => (
            "Rename this computer",
            "Computer name",
            "Save",
            gtk::InputPurpose::FreeForm,
        ),
    };
    let dialog = gtk::Dialog::builder()
        .title(title)
        .transient_for(parent)
        .modal(true)
        .destroy_with_parent(true)
        .default_width(440)
        .build();
    dialog.add_button("Cancel", gtk::ResponseType::Cancel);
    dialog.add_button(accept, gtk::ResponseType::Accept);
    dialog.set_default_response(gtk::ResponseType::Accept);

    let entry = gtk::Entry::builder()
        .text(value)
        .input_purpose(purpose)
        .activates_default(true)
        .build();
    if let Some(accessible) = entry.accessible() {
        accessible.set_name(name);
    }
    let label = gtk::Label::builder().label(name).xalign(0.0).build();
    label.set_mnemonic_widget(Some(&entry));
    let content = dialog.content_area();
    content.set_border_width(12);
    content.set_spacing(6);
    content.add(&label);
    content.add(&entry);
    complete_on_close(parent, &dialog, &entry, reply, active);
    dialog.show_all();
    entry.grab_focus();
}

fn complete_on_close(
    parent: &gtk::ApplicationWindow,
    dialog: &gtk::Dialog,
    entry: &gtk::Entry,
    reply: Reply,
    active: OwnedMutexGuard<()>,
) {
    let answer = Rc::new(Cell::new(None));
    let final_answer = answer.clone();
    let completion = Cell::new(Some((reply, active)));
    let child = dialog.downgrade();
    let parent_hide = parent.connect_hide(move |_| {
        if let Some(dialog) = child.upgrade() {
            dialog.close();
        }
    });
    let parent = parent.downgrade();
    let parent_hide = Cell::new(Some(parent_hide));
    dialog.connect_destroy(move |_| {
        if let Some((reply, active)) = completion.take() {
            if let (Some(parent), Some(handler)) = (parent.upgrade(), parent_hide.take()) {
                parent.disconnect(handler);
            }
            drop(active);
            let _ = reply.send(Ok(final_answer.take()));
        }
    });
    let input = entry.clone();
    dialog.connect_response(move |dialog, response| {
        if response == gtk::ResponseType::Accept {
            answer.set(Some(input.text().to_string()));
        }
        // Neither widget is accessed after GTK destroys the dialog and its children.
        unsafe {
            dialog.destroy();
        }
    });
}
