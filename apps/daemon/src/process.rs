//! The only place the Daemon, its Hosts and its helpers create child processes.
//!
//! On Windows the Daemon and Hosts run as GUI-subsystem Task binaries, so they have no console for
//! a child to share. Windows then gives every console program they start a console of its own,
//! shown as a Windows Terminal window when that is the default terminal, unless the parent asks
//! for a windowless one. A CLI run from a visible terminal keeps sharing it, so prompts, colour and
//! Ctrl+C still reach its children. `apps/daemon/clippy.toml` rejects every other constructor.

use std::ffi::OsStr;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[expect(clippy::disallowed_methods)]
pub fn command(program: impl AsRef<OsStr>) -> std::process::Command {
    #[cfg_attr(not(windows), expect(unused_mut))]
    let mut command = std::process::Command::new(program);
    #[cfg(windows)]
    if !has_visible_console() {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

pub fn async_command(program: impl AsRef<OsStr>) -> tokio::process::Command {
    command(program).into()
}

/// A GUI-subsystem process has no console, and one started with `CREATE_NO_WINDOW` has a console
/// without a window. Neither may let a child create a visible console.
#[cfg(windows)]
fn has_visible_console() -> bool {
    !unsafe { windows_sys::Win32::System::Console::GetConsoleWindow() }.is_null()
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::process::CommandExt;

    const STAGE: &str = "STOA_PROCESS_TEST_STAGE";
    const DETACHED_PROCESS: u32 = 0x0000_0008;

    fn rerun(mut command: std::process::Command, stage: &str) {
        let output = command
            .env(STAGE, stage)
            .args([
                "--exact",
                "process::tests::console_less_parents_start_windowless_children",
                "--nocapture",
            ])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{stage} failed: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    /// Reproduces a Task binary, which has no console, starting a console program.
    #[test]
    fn console_less_parents_start_windowless_children() {
        let executable = std::env::current_exe().unwrap();
        match std::env::var(STAGE).as_deref() {
            Ok("child") => assert!(!has_visible_console()),
            Ok("parent") => {
                assert!(!has_visible_console());
                rerun(command(&executable), "child");
            }
            _ => {
                let mut parent = std::process::Command::new(&executable);
                parent.creation_flags(DETACHED_PROCESS);
                rerun(parent, "parent");
            }
        }
    }
}
