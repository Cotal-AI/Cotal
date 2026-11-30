use serde::{Deserialize, Serialize};

/// Only these operations cross the retained Agent apps pipe. The native session is not a field.
#[derive(Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "kebab-case", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(crate) enum AgentAppRequest {
    List {
        #[serde(skip_serializing_if = "Option::is_none")]
        refresh: Option<bool>,
    },
    Install {
        app: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        confirmation: Option<String>,
    },
    Update { app: String },
    Remove { app: String },
    SignIn { app: String },
    SignOut { app: String },
    Switch { app: String },
    Operation {
        operation_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        after: Option<u64>,
    },
    Cancel { operation_id: String },
    Answer { operation_id: String, code: String },
}

impl AgentAppRequest {
    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        match self {
            Self::List { refresh } => {
                if *refresh == Some(false) { return Err("Invalid agent app refresh."); }
            },
            Self::Install { app, .. } | Self::Update { app } | Self::Remove { app } | Self::SignIn { app }
            | Self::SignOut { app } | Self::Switch { app } => {
                let bytes = app.as_bytes();
                let alphanumeric = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
                if bytes.is_empty() || bytes.len() > 64 || !alphanumeric(bytes[0]) ||
                    !bytes.iter().copied().all(|c| alphanumeric(c) || c == b'-' || c == b'_') {
                    return Err("Invalid application name.");
                }
            },
            Self::Operation { operation_id, after } => {
                validate_id(operation_id)?;
                if after.is_some_and(|seq| seq > 9_007_199_254_740_991) {
                    return Err("Invalid progress position.");
                }
            },
            Self::Cancel { operation_id } => validate_id(operation_id)?,
            Self::Answer { operation_id, code } => {
                validate_id(operation_id)?;
                // The host additionally checks the maker's exact format and the live prompt.
                // The native layer rejects URLs, whitespace and non-printing characters up front.
                if code.is_empty() || code.len() > 512 || code.bytes().any(|c| !c.is_ascii_graphic()) ||
                    code.contains("://") {
                    return Err("Paste only the code shown by the application’s sign-in page.");
                }
            },
        }
        if let Self::Install { confirmation: Some(value), .. } = self {
            if value.len() != 64 || !value.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
                return Err("Invalid installer confirmation.");
            }
        }
        Ok(())
    }
}

fn validate_id(value: &str) -> Result<(), &'static str> {
    if value.is_empty() || value.len() > 64 || !value.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_') {
        return Err("Invalid agent app operation.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_closed_native_requests_are_serialized() {
        for request in [json!({"op":"list"}), json!({"op":"list","refresh":true}), json!({"op":"install","app":"claude"}),
                        json!({"op":"install","app":"third-party","confirmation":"a".repeat(64)}),
                        json!({"op":"operation","operationId":"fixture-1","after":0}),
                        json!({"op":"cancel","operationId":"fixture-1"}),
                        json!({"op":"answer","operationId":"fixture-1","code":"fixture-only"})] {
            let parsed: AgentAppRequest = serde_json::from_value(request.clone()).unwrap();
            assert!(parsed.validate().is_ok());
            assert_eq!(serde_json::to_value(parsed).unwrap(), request);
        }
        for request in [json!({"op":"list","session":"forged"}),
                        json!({"op":"install","app":"claude","command":"other"}),
                        json!({"op":"sign-out","app":"claude","path":"/other"}),
                        json!({"op":"operation","operationId":"a","after":-1}),
                        json!({"op":"answer","operationId":"a","code":"fixture-only","url":"https://example.invalid"})] {
            assert!(serde_json::from_value::<AgentAppRequest>(request).is_err());
        }
    }

    #[test]
    fn refuses_invalid_installer_confirmations() {
        let invalid = AgentAppRequest::Install { app: "third-party".into(), confirmation: Some("https://example.invalid".into()) };
        assert_eq!(invalid.validate(), Err("Invalid installer confirmation."));
    }

    #[test]
    fn refusal_copy_does_not_include_answer_content() {
        for code in ["https://example.invalid/hidden", "fixture\nvalue", "", "💡"] {
            let request = AgentAppRequest::Answer { operation_id: "fixture-1".into(), code: code.into() };
            assert_eq!(request.validate(), Err("Paste only the code shown by the application’s sign-in page."));
        }
    }
}
