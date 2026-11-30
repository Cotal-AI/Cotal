use gtk::{glib, prelude::*, Dialog, Entry, InputPurpose, Label, ResponseType};
use serde::Deserialize;
use tauri::{Manager, WebviewWindow};
use tokio::sync::{oneshot, Semaphore};

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Field {
    HostUrl,
    ComputerName,
}

static EDITOR: Semaphore = Semaphore::const_new(1);

#[tauri::command]
pub(crate) async fn edit_text(
    window: WebviewWindow,
    field: Field,
    initial: String,
    invalid: bool,
) -> Result<Option<String>, String> {
    if window.label() != "main" || initial.contains('\0') || initial.len() > u16::MAX.into() {
        return Err("The text editor received an invalid request.".into());
    }
    let permit = EDITOR.try_acquire().map_err(|_| "A text editor is already open.")?;
    let activity = window.state::<crate::app_activity::Activity>().request()?;
    let (send, receive) = oneshot::channel();
    let main = window.clone();
    window.run_on_main_thread(move || {
        glib::MainContext::default().spawn_local(async move {
            let result = match main.gtk_window() {
                Ok(parent) if parent.is_visible() => Ok(edit(&parent, field, &initial, invalid).await),
                Ok(_) => Ok(None),
                Err(error) => Err(error.to_string()),
            };
            drop((permit, activity));
            let _ = send.send(result);
        });
    }).map_err(|error| error.to_string())?;
    receive.await.map_err(|_| "The text editor closed without a response.".to_string())?
}

// WebKitGTK exposes Text but not EditableText for its HTML entries.
async fn edit(parent: &gtk::ApplicationWindow, field: Field, initial: &str, invalid: bool) -> Option<String> {
    let (title, label, confirm, purpose, error) = match field {
        Field::HostUrl => ("Use another Cotal host", "Cotal host sign-in URL", "Use host", InputPurpose::Url,
            "Enter an HTTPS or loopback HTTP URL without credentials, a query or a fragment."),
        Field::ComputerName => ("Rename this computer", "Computer name", "Save", InputPurpose::FreeForm,
            "Use 1 to 128 characters with no control characters or line breaks."),
    };
    let dialog = Dialog::builder().title(title).transient_for(parent).modal(true)
        .destroy_with_parent(true).default_width(420).build();
    dialog.add_button("Cancel", ResponseType::Cancel);
    dialog.add_button(confirm, ResponseType::Accept);
    dialog.set_default_response(ResponseType::Accept);

    let entry = Entry::builder().text(initial).input_purpose(purpose).activates_default(true).build();
    if let Some(accessible) = entry.accessible() {
        accessible.set_name(label);
        if invalid { accessible.set_description(error); }
    }
    let label = Label::builder().label(label).xalign(0.0).mnemonic_widget(&entry).build();
    let content = dialog.content_area();
    content.set_border_width(12);
    content.set_spacing(8);
    content.add(&label);
    content.add(&entry);
    if invalid {
        let message = Label::builder().label(error).xalign(0.0).wrap(true).build();
        content.add(&message);
    }
    content.show_all();
    let field = entry.clone();
    dialog.connect_map(move |dialog| {
        field.grab_focus();
        dialog.present();
    });
    let response = dialog.run_future().await;
    let result = (response == ResponseType::Accept).then(|| entry.text().to_string());
    dialog.close();
    if parent.is_visible() { parent.present(); }
    result
}
