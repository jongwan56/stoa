use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Manager};

static APP: OnceLock<AppHandle> = OnceLock::new();

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionNotification {
    pane_id: String,
    /// The Server's title and body, which Android Push shows too.
    title: String,
    body: String,
    /// An agent that goes on once its background work ends, shown without sound.
    quiet: bool,
}

impl CompletionNotification {
    fn validate(&self) -> Result<(), String> {
        self.pane_id
            .parse::<stoa_domain::PaneId>()
            .map_err(|_| "invalid notification Pane")?;
        if self.title.len() > 4096 || self.body.len() > 16384 {
            return Err("invalid notification data".into());
        }
        Ok(())
    }

    fn title(&self) -> String {
        self.title.replace('\0', "�")
    }

    fn body(&self) -> String {
        self.body.replace('\0', "�")
    }

    /// The body as at most two lines: a Windows toast shows the title and two more texts.
    #[cfg(any(target_os = "windows", test))]
    fn body_lines(&self) -> Vec<String> {
        let body = self.body();
        match body.split_once('\n') {
            Some((first, rest)) => vec![first.to_owned(), rest.replace('\n', " · ")],
            None => vec![body],
        }
    }

    /// The Windows toast, silent when the notification is quiet.
    #[cfg(any(target_os = "windows", test))]
    fn toast_xml(&self) -> String {
        let lines: String = self
            .body_lines()
            .iter()
            .map(|line| format!("<text>{}</text>", escape_xml(line)))
            .collect();
        let audio = if self.quiet {
            "<audio silent=\"true\"/>"
        } else {
            ""
        };
        format!(
            "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text>{lines}</binding></visual>{audio}</toast>",
            escape_xml(&self.title()),
        )
    }
}

/// The OS identifier a Pane's notification is shown and recalled under, so a newer one replaces
/// it. A Windows toast tag holds at most 16 characters: 96 bits of the Pane's SHA-256.
fn pane_identifier(pane_id: &str) -> Result<String, String> {
    let pane = pane_id
        .parse::<stoa_domain::PaneId>()
        .map_err(|_| "invalid notification Pane")?;
    let mut identifier = URL_SAFE_NO_PAD.encode(Sha256::digest(pane.to_string()));
    identifier.truncate(16);
    Ok(identifier)
}

fn open_pane(pane_id: &str) {
    if pane_id.parse::<stoa_domain::PaneId>().is_err() {
        return;
    }
    if let Some(app) = APP.get()
        && let Some(window) = app.get_webview_window(crate::main_window::LABEL)
    {
        // The window may be hidden (closed on macOS) or minimized; show it before the Pane opens.
        crate::main_window::show(app);
        let _ = window.emit("stoa-notification-open", pane_id);
    }
}

pub fn initialize(app: AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let _ = APP.set(app);
    #[cfg(target_os = "macos")]
    unsafe {
        macos::stoa_notifications_initialize(macos::on_open);
    }
    Ok(())
}

#[tauri::command]
pub async fn notification_permission(app: AppHandle, request: bool) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    let value = macos::call(app, move |context| unsafe {
        macos::stoa_notifications_permission(request, macos::on_result, context);
    })
    .await?;
    #[cfg(target_os = "windows")]
    let value = {
        let _ = (app, request); // Win32 apps have no runtime permission dialog; the OS owns this setting.
        windows::permission()?
    };
    Ok(match value {
        1 => "granted",
        2 => "prompt",
        _ => "denied",
    }
    .into())
}

#[tauri::command]
pub async fn notification_show(
    app: AppHandle,
    notification: CompletionNotification,
) -> Result<bool, String> {
    notification.validate()?;
    let identifier = pane_identifier(&notification.pane_id)?;
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        let id = CString::new(identifier).map_err(|_| "invalid notification ID")?;
        let title = CString::new(notification.title()).map_err(|_| "invalid notification title")?;
        let body = CString::new(notification.body()).map_err(|_| "invalid notification body")?;
        let pane = CString::new(notification.pane_id).map_err(|_| "invalid notification Pane")?;
        let quiet = notification.quiet;
        macos::call(app, move |context| unsafe {
            macos::stoa_notifications_show(
                id.as_ptr(),
                title.as_ptr(),
                body.as_ptr(),
                pane.as_ptr(),
                quiet,
                macos::on_result,
                context,
            );
        })
        .await
        .map(|value| value == 1)
    }
    #[cfg(target_os = "windows")]
    {
        let _ = app;
        windows::show(&identifier, notification)
    }
}

/// Removes the Pane's notification if this computer still shows it. Web asks only when the read
/// event is the one the Pane shows.
#[tauri::command]
pub async fn notification_dismiss(app: AppHandle, pane_id: String) -> Result<(), String> {
    let identifier = pane_identifier(&pane_id)?;
    #[cfg(target_os = "macos")]
    {
        let id = std::ffi::CString::new(identifier).map_err(|_| "invalid notification ID")?;
        app.run_on_main_thread(move || unsafe { macos::stoa_notifications_remove(id.as_ptr()) })
            .map_err(|error| error.to_string())
    }
    #[cfg(target_os = "windows")]
    {
        let _ = app;
        windows::remove(&identifier)
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{CStr, c_char, c_void};
    use tauri::AppHandle;
    use tokio::sync::oneshot;

    unsafe extern "C" {
        pub fn stoa_notifications_initialize(on_open: extern "C" fn(*const c_char));
        pub fn stoa_notifications_permission(
            request: bool,
            callback: extern "C" fn(*mut c_void, i32),
            context: *mut c_void,
        );
        pub fn stoa_notifications_show(
            id: *const c_char,
            title: *const c_char,
            body: *const c_char,
            pane: *const c_char,
            quiet: bool,
            callback: extern "C" fn(*mut c_void, i32),
            context: *mut c_void,
        );
        pub fn stoa_notifications_remove(id: *const c_char);
    }

    pub extern "C" fn on_open(pane: *const c_char) {
        if !pane.is_null() {
            // The Objective-C delegate owns this UTF-8 string for the duration of the call.
            if let Ok(pane) = unsafe { CStr::from_ptr(pane) }.to_str() {
                super::open_pane(pane);
            }
        }
    }

    pub extern "C" fn on_result(context: *mut c_void, result: i32) {
        // Each native completion consumes exactly one boxed sender created by call().
        let sender = unsafe { Box::from_raw(context.cast::<oneshot::Sender<i32>>()) };
        let _ = sender.send(result);
    }

    pub async fn call(
        app: AppHandle,
        start: impl FnOnce(*mut c_void) + Send + 'static,
    ) -> Result<i32, String> {
        let (sender, receiver) = oneshot::channel();
        let context = Box::into_raw(Box::new(sender)) as usize;
        if let Err(error) = app.run_on_main_thread(move || start(context as *mut c_void)) {
            // Dispatch never happened, so no native callback can consume this sender.
            unsafe {
                drop(Box::from_raw(context as *mut oneshot::Sender<i32>));
            }
            return Err(error.to_string());
        }
        let result = receiver
            .await
            .map_err(|_| "notification operation cancelled")?;
        if result < 0 {
            Err("macOS notification operation failed".into())
        } else {
            Ok(result)
        }
    }
}

#[cfg(target_os = "windows")]
mod windows {
    use super::CompletionNotification;
    use ::windows::{
        Data::Xml::Dom::XmlDocument,
        Foundation::{DateTime, PropertyValue, TypedEventHandler},
        UI::Notifications::{
            NotificationSetting, ToastNotification, ToastNotificationManager, ToastNotifier,
        },
        core::{HSTRING, Interface},
    };
    use std::{
        collections::VecDeque,
        sync::Mutex,
        time::{Duration, SystemTime, UNIX_EPOCH},
    };

    static TOASTS: Mutex<VecDeque<ToastNotification>> = Mutex::new(VecDeque::new());
    /// The bundle identifier, which Windows uses as the app's notification identity.
    const APP_ID: &str = env!("STOA_APP_IDENTIFIER");
    const GROUP: &str = "agent-completed";

    // A newly installed Win32 app has no notification settings until its first toast. Serialize
    // recovery so simultaneous permission/display calls cannot leave initialization toasts behind.
    static REGISTRATION: Mutex<()> = Mutex::new(());
    const REGISTRATION_TAG: &str = "initialization";
    const REGISTRATION_GROUP: &str = "stoa-system";

    fn setting(notifier: &ToastNotifier) -> Result<NotificationSetting, String> {
        let _registration = REGISTRATION
            .lock()
            .map_err(|_| "notification registration unavailable")?;
        match notifier.Setting() {
            Ok(setting) => return Ok(setting),
            Err(error) if error.code().0 == 0x80070490_u32 as i32 => {}
            Err(error) => return Err(error.to_string()),
        }

        // Match Microsoft Toolkit's PreRegisterIdentityLessApp before querying Setting. Only
        // ERROR_NOT_FOUND needs this: never convert an OS denial or another failure to permission.
        let xml = XmlDocument::new().map_err(|e| e.to_string())?;
        xml.LoadXml(&HSTRING::from(
            "<toast><visual><binding template=\"ToastGeneric\"><text>Stoa</text></binding></visual><audio silent=\"true\"/></toast>",
        ))
        .map_err(|e| e.to_string())?;
        let toast = ToastNotification::CreateToastNotification(&xml).map_err(|e| e.to_string())?;
        toast.SetSuppressPopup(true).map_err(|e| e.to_string())?;
        toast
            .SetTag(&HSTRING::from(REGISTRATION_TAG))
            .map_err(|e| e.to_string())?;
        toast
            .SetGroup(&HSTRING::from(REGISTRATION_GROUP))
            .map_err(|e| e.to_string())?;
        // Windows DateTime is measured in 100 ns ticks since 1601. Expire the quiet toast even
        // if the process exits between Show and removal from notification history.
        let expires = (SystemTime::now() + Duration::from_secs(15))
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?;
        let expiration = PropertyValue::CreateDateTime(DateTime {
            UniversalTime: (expires.as_nanos() / 100) as i64 + 116_444_736_000_000_000,
        })
        .and_then(|value| value.cast::<::windows::Foundation::IReference<DateTime>>())
        .map_err(|e| e.to_string())?;
        toast
            .SetExpirationTime(&expiration)
            .map_err(|e| e.to_string())?;
        notifier.Show(&toast).map_err(|e| e.to_string())?;
        ToastNotificationManager::History()
            .and_then(|history| {
                history.RemoveGroupedTagWithId(
                    &HSTRING::from(REGISTRATION_TAG),
                    &HSTRING::from(REGISTRATION_GROUP),
                    &HSTRING::from(APP_ID),
                )
            })
            .map_err(|e| e.to_string())?;
        notifier.Setting().map_err(|e| e.to_string())
    }

    pub fn permission() -> Result<i32, String> {
        let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_ID))
            .map_err(|e| e.to_string())?;
        Ok(if setting(&notifier)? == NotificationSetting::Enabled {
            1
        } else {
            0
        })
    }

    #[test]
    #[ignore = "requires an installed Stoa app on Windows; initializes its OS notification settings"]
    fn installed_app_notification_registration() {
        let notifier =
            ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_ID)).unwrap();
        eprintln!("Before registration: {:?}", notifier.Setting());
        let registered = setting(&notifier).unwrap();
        eprintln!("After registration: {registered:?}");
        assert_eq!(notifier.Setting().unwrap(), registered);
        assert_eq!(setting(&notifier).unwrap(), registered);
        let history = ToastNotificationManager::History()
            .unwrap()
            .GetHistoryWithId(&HSTRING::from(APP_ID))
            .unwrap();
        for toast in history {
            assert!(
                toast.Tag().unwrap() != REGISTRATION_TAG
                    || toast.Group().unwrap() != REGISTRATION_GROUP
            );
        }
    }

    pub fn show(identifier: &str, notification: CompletionNotification) -> Result<bool, String> {
        let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_ID))
            .map_err(|e| e.to_string())?;
        if setting(&notifier)? != NotificationSetting::Enabled {
            return Ok(false);
        }
        let xml = XmlDocument::new().map_err(|e| e.to_string())?;
        xml.LoadXml(&HSTRING::from(notification.toast_xml()))
            .map_err(|e| e.to_string())?;
        let toast = ToastNotification::CreateToastNotification(&xml).map_err(|e| e.to_string())?;
        toast
            .SetTag(&HSTRING::from(identifier))
            .map_err(|e| e.to_string())?;
        toast
            .SetGroup(&HSTRING::from(GROUP))
            .map_err(|e| e.to_string())?;
        let pane_id = notification.pane_id;
        toast
            .Activated(&TypedEventHandler::<
                ToastNotification,
                ::windows::core::IInspectable,
            >::new(move |_, _| {
                super::open_pane(&pane_id);
                Ok(())
            }))
            .map_err(|e| e.to_string())?;
        notifier.Show(&toast).map_err(|e| e.to_string())?;
        // Keep activation callbacks alive while bounding native state for long-running apps. The
        // toast this one replaced is gone.
        let mut toasts = TOASTS
            .lock()
            .map_err(|_| "notification state unavailable")?;
        let tag = HSTRING::from(identifier);
        toasts.retain(|shown| !shown.Tag().is_ok_and(|value| value == tag));
        toasts.push_back(toast);
        while toasts.len() > 256 {
            toasts.pop_front();
        }
        Ok(true)
    }

    pub fn remove(identifier: &str) -> Result<(), String> {
        let tag = HSTRING::from(identifier);
        let group = HSTRING::from(GROUP);
        // A toast still on screen leaves through its notifier; history holds the rest.
        let shown: Vec<ToastNotification> = TOASTS
            .lock()
            .map_err(|_| "notification state unavailable")?
            .iter()
            .filter(|toast| {
                toast.Tag().is_ok_and(|value| value == tag)
                    && toast.Group().is_ok_and(|value| value == group)
            })
            .cloned()
            .collect();
        if !shown.is_empty() {
            let notifier =
                ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_ID))
                    .map_err(|e| e.to_string())?;
            for toast in &shown {
                // A toast the user already closed cannot be hidden again.
                let _ = notifier.Hide(toast);
            }
        }
        ToastNotificationManager::History()
            .and_then(|history| {
                history.RemoveGroupedTagWithId(&tag, &group, &HSTRING::from(APP_ID))
            })
            .map_err(|e| e.to_string())
    }
}

#[cfg(any(target_os = "windows", test))]
fn escape_xml(value: &str) -> String {
    value
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'))
        .map(|c| match c {
            '&' => "&amp;".into(),
            '<' => "&lt;".into(),
            '>' => "&gt;".into(),
            '"' => "&quot;".into(),
            '\'' => "&apos;".into(),
            _ => c.to_string(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn data() -> serde_json::Value {
        serde_json::json!({"paneId":stoa_domain::PaneId::new().to_string(),
            "workspaceName":"W","tabName":"T","title":"완료 · 작업","body":"답\nW · Host","quiet":false})
    }

    #[test]
    fn the_servers_title_and_body_are_shown() {
        let notification: CompletionNotification = serde_json::from_value(data()).unwrap();
        assert!(notification.validate().is_ok());
        assert_eq!(notification.title(), "완료 · 작업");
        assert_eq!(notification.body(), "답\nW · Host");
        assert_eq!(notification.body_lines(), ["답", "W · Host"]);
        let mut partial = data();
        partial.as_object_mut().unwrap().remove("body");
        assert!(serde_json::from_value::<CompletionNotification>(partial).is_err());
    }

    #[test]
    fn notification_text_cannot_inject_windows_toast_markup() {
        assert_eq!(
            escape_xml("<text a=\"x\">&\0'"),
            "&lt;text a=&quot;x&quot;&gt;&amp;&apos;"
        );
    }
    #[test]
    fn notification_requires_a_pane_and_bounded_text() {
        let mut notification = CompletionNotification {
            pane_id: "invalid".into(),
            title: "Title".into(),
            body: "Body".into(),
            quiet: false,
        };
        assert!(notification.validate().is_err());
        notification.pane_id = stoa_domain::PaneId::new().to_string();
        assert!(notification.validate().is_ok());
        notification.body = "x".repeat(16385);
        assert!(notification.validate().is_err());
    }

    #[test]
    fn a_panes_notifications_share_one_identifier_a_windows_tag_can_hold() {
        let pane = stoa_domain::PaneId::new().to_string();
        let identifier = pane_identifier(&pane).unwrap();
        assert_eq!(identifier.len(), 16);
        assert_eq!(pane_identifier(&pane.to_uppercase()).unwrap(), identifier);
        assert_ne!(
            pane_identifier(&stoa_domain::PaneId::new().to_string()).unwrap(),
            identifier
        );
        assert!(pane_identifier("").is_err());
    }

    #[test]
    fn a_notification_says_whether_it_is_quiet() {
        let mut data = data();
        data["quiet"] = true.into();
        let quiet: CompletionNotification = serde_json::from_value(data.clone()).unwrap();
        assert!(quiet.quiet);
        assert!(
            quiet
                .toast_xml()
                .ends_with("</visual><audio silent=\"true\"/></toast>")
        );
        data["quiet"] = false.into();
        let loud: CompletionNotification = serde_json::from_value(data.clone()).unwrap();
        assert!(!loud.toast_xml().contains("<audio"));
        data.as_object_mut().unwrap().remove("quiet");
        assert!(serde_json::from_value::<CompletionNotification>(data).is_err());
    }
}
