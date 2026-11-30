use gtk::{atk::prelude::AtkObjectExt, prelude::*};

#[derive(serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Field {
    Host,
    ComputerName,
}

#[tauri::command]
pub(crate) async fn edit_text(
    window: tauri::WebviewWindow,
    field: Field,
    value: String,
) -> Result<Option<String>, String> {
    if window.label() != "main" || value.contains('\0') {
        return Err("The text editor could not open.".into());
    }
    let (send, receive) = tokio::sync::oneshot::channel();
    let parent = window.clone();
    window.run_on_main_thread(move || {
        gtk::glib::MainContext::default().spawn_local(async move {
            let result = match parent.gtk_window() {
                Ok(parent) => Ok(edit(&parent, field, &value).await),
                Err(error) => Err(error.to_string()),
            };
            let _ = send.send(result);
        });
    }).map_err(|error| error.to_string())?;
    receive.await.map_err(|_| "The text editor closed without a result.")?
}

async fn edit(parent: &gtk::ApplicationWindow, field: Field, value: &str) -> Option<String> {
    // The WebKitGTK AT-SPI backend does not implement EditableText for HTML inputs.
    let (label, accept, help) = match field {
        Field::Host => (
            "Cotal host sign-in URL",
            "Apply",
            Some("Ask the person running your Cotal host for its sign-in URL."),
        ),
        Field::ComputerName => ("Computer name", "Save", None),
    };
    let dialog = gtk::Dialog::with_buttons(
        Some(label), Some(parent), gtk::DialogFlags::MODAL | gtk::DialogFlags::DESTROY_WITH_PARENT,
        &[("Cancel", gtk::ResponseType::Cancel), (accept, gtk::ResponseType::Accept)],
    );
    dialog.set_default_response(gtk::ResponseType::Accept);
    let entry = gtk::Entry::builder().text(value).activates_default(true).width_chars(38).build();
    if matches!(field, Field::Host) {
        entry.set_input_purpose(gtk::InputPurpose::Url);
    }
    let content = dialog.content_area();
    content.set_border_width(12);
    content.set_spacing(6);
    let caption = gtk::Label::new(Some(label));
    caption.set_xalign(0.0);
    caption.set_mnemonic_widget(Some(&entry));
    if let Some(accessible) = entry.accessible() {
        accessible.set_name(label);
    }
    content.pack_start(&caption, false, false, 0);
    content.pack_start(&entry, false, false, 0);
    if let Some(help) = help {
        let help = gtk::Label::new(Some(help));
        help.set_line_wrap(true);
        help.set_xalign(0.0);
        content.pack_start(&help, false, false, 0);
    }
    content.show_all();
    entry.grab_focus();
    let result = (dialog.run_future().await == gtk::ResponseType::Accept).then(|| entry.text().to_string());
    dialog.close();
    result
}
