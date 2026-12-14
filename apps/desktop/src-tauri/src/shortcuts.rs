//! The macOS menu bar, in the app's language (`crate::i18n`). Stoa's own items reach the hosted page as fixed
//! `stoa-app-shortcut` action IDs, only while the window shows the app origin; Cmd+W closes the
//! focused Pane and Shift+Cmd+W the window, which hides it. The WebView gives key equivalents to
//! the page first, and a menu item acts only on keys the page leaves. AppKit's own items keep their
//! standard actions and are titled here, because muda names them in English.
use crate::i18n::Phrase;
use tauri::{
    Manager,
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
};

/// A page action: its ID, label and accelerator.
type Action = (&'static str, Phrase, &'static str);

const SETTINGS: Action = ("settings", Phrase::MenuSettings, "Cmd+Comma");
const NEW_WORKSPACE: Action = ("newWorkspace", Phrase::MenuNewWorkspace, "Cmd+N");
const NEW_TAB: Action = ("newTab", Phrase::MenuNewTab, "Cmd+T");
const REOPEN_CLOSED: Action = ("reopenClosed", Phrase::MenuReopenClosed, "Shift+Cmd+T");
const SPLIT_HORIZONTAL: Action = (
    "splitHorizontal",
    Phrase::MenuSplitHorizontal,
    "Cmd+Backslash",
);
const SPLIT_VERTICAL: Action = ("splitVertical", Phrase::MenuSplitVertical, "Cmd+Minus");
const CLOSE_PANE: Action = ("closePane", Phrase::MenuClosePane, "Cmd+W");
const PREVIOUS_TAB: Action = (
    "previousTab",
    Phrase::MenuPreviousTab,
    "Shift+Cmd+BracketLeft",
);
const NEXT_TAB: Action = ("nextTab", Phrase::MenuNextTab, "Shift+Cmd+BracketRight");

const PAGE_ACTIONS: [Action; 9] = [
    SETTINGS,
    NEW_WORKSPACE,
    NEW_TAB,
    REOPEN_CLOSED,
    SPLIT_HORIZONTAL,
    SPLIT_VERTICAL,
    CLOSE_PANE,
    PREVIOUS_TAB,
    NEXT_TAB,
];

const CLOSE_WINDOW: &str = "closeWindow";

pub fn install(app: &tauri::App) -> tauri::Result<()> {
    let action = |(id, label, accelerator): Action| {
        MenuItem::with_id(app, id, label.text(), true, Some(accelerator))
    };
    let separator = || PredefinedMenuItem::separator(app);
    let app_menu = Submenu::with_items(
        app,
        "Stoa",
        true,
        &[
            &PredefinedMenuItem::about(app, Some(Phrase::MenuAbout.text()), None)?,
            &separator()?,
            &action(SETTINGS)?,
            &separator()?,
            &PredefinedMenuItem::services(app, Some(Phrase::MenuServices.text()))?,
            &separator()?,
            &PredefinedMenuItem::hide(app, Some(Phrase::MenuHide.text()))?,
            &PredefinedMenuItem::hide_others(app, Some(Phrase::MenuHideOthers.text()))?,
            &PredefinedMenuItem::show_all(app, Some(Phrase::MenuShowAll.text()))?,
            &separator()?,
            &PredefinedMenuItem::quit(app, Some(Phrase::MenuQuit.text()))?,
        ],
    )?;
    let file_menu = Submenu::with_items(
        app,
        Phrase::MenuFile.text(),
        true,
        &[
            &action(NEW_WORKSPACE)?,
            &action(NEW_TAB)?,
            &action(REOPEN_CLOSED)?,
            &separator()?,
            &action(SPLIT_HORIZONTAL)?,
            &action(SPLIT_VERTICAL)?,
            &separator()?,
            &action(CLOSE_PANE)?,
            &MenuItem::with_id(
                app,
                CLOSE_WINDOW,
                Phrase::MenuCloseWindow.text(),
                true,
                Some("Shift+Cmd+W"),
            )?,
        ],
    )?;
    let edit_menu = Submenu::with_items(
        app,
        Phrase::MenuEdit.text(),
        true,
        &[
            &PredefinedMenuItem::undo(app, Some(Phrase::MenuUndo.text()))?,
            &PredefinedMenuItem::redo(app, Some(Phrase::MenuRedo.text()))?,
            &separator()?,
            &PredefinedMenuItem::cut(app, Some(Phrase::MenuCut.text()))?,
            &PredefinedMenuItem::copy(app, Some(Phrase::MenuCopy.text()))?,
            &PredefinedMenuItem::paste(app, Some(Phrase::MenuPaste.text()))?,
            &PredefinedMenuItem::select_all(app, Some(Phrase::MenuSelectAll.text()))?,
        ],
    )?;
    let view_menu = Submenu::with_items(
        app,
        Phrase::MenuView.text(),
        true,
        &[
            &action(PREVIOUS_TAB)?,
            &action(NEXT_TAB)?,
            &separator()?,
            // AppKit retitles this item while the window is in full screen.
            &PredefinedMenuItem::fullscreen(app, Some(Phrase::MenuFullScreen.text()))?,
        ],
    )?;
    let window_menu = Submenu::with_items(
        app,
        Phrase::MenuWindow.text(),
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some(Phrase::MenuMinimize.text()))?,
            &PredefinedMenuItem::maximize(app, Some(Phrase::MenuZoom.text()))?,
            &separator()?,
            &PredefinedMenuItem::bring_all_to_front(app, Some(Phrase::MenuBringAllToFront.text()))?,
        ],
    )?;
    let help_menu = Submenu::new(app, Phrase::MenuHelp.text(), true)?;
    app.set_menu(Menu::with_items(
        app,
        &[
            &app_menu,
            &file_menu,
            &edit_menu,
            &view_menu,
            &window_menu,
            &help_menu,
        ],
    )?)?;
    // AppKit lists the windows and adds its window commands to this menu, and puts the menu
    // search field in the help menu; both need the menus already in the menu bar.
    window_menu.set_as_windows_menu_for_nsapp()?;
    help_menu.set_as_help_menu_for_nsapp()?;
    app.on_menu_event(|app, event| {
        let id = event.id().as_ref();
        if let Some(picker) = app
            .get_webview_window(crate::daemon_picker::LABEL)
            .filter(|picker| picker.is_focused().unwrap_or(false))
        {
            if id == CLOSE_WINDOW || id == CLOSE_PANE.0 {
                let _ = picker.close();
            }
            return;
        }
        let Some(window) = app.get_webview_window(crate::main_window::LABEL) else {
            return;
        };
        if id == CLOSE_WINDOW {
            // Goes through CloseRequested, which hides the window like its close button.
            let _ = window.close();
            return;
        }
        let Some((action, _, _)) = PAGE_ACTIONS.iter().find(|(action, _, _)| *action == id) else {
            return;
        };
        if !window
            .url()
            .is_ok_and(|url| crate::origin::is_app_url(window.app_handle(), &url))
        {
            return;
        }
        // Only fixed local action identifiers cross into the trusted hosted Web UI.
        let focus = crate::browser_pane::focused_pane().map_or_else(String::new, |pane| {
            format!("window.dispatchEvent(new CustomEvent('stoa-browser-focus',{{detail:'{pane}'}}));")
        });
        let _ = window.eval(format!(
            "{focus}window.dispatchEvent(new CustomEvent('stoa-app-shortcut',{{detail:'{action}'}}))"
        ));
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_actions_are_unique_and_include_tab_navigation() {
        let ids: Vec<_> = PAGE_ACTIONS.iter().map(|(id, _, _)| *id).collect();
        let mut unique = ids.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), ids.len());
        assert!(ids.contains(&"previousTab") && ids.contains(&"nextTab"));
        assert!(ids.contains(&"reopenClosed"));
        assert!(!ids.contains(&CLOSE_WINDOW));
        // The IDs are interpolated into a JavaScript string literal.
        assert!(
            ids.iter()
                .all(|id| id.chars().all(|c| c.is_ascii_alphanumeric()))
        );
    }
}
