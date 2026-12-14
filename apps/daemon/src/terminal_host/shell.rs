//! What a Stoa Terminal's shell adds after the user's own startup files: the directory where
//! `claude`, `codex` and `agy` run the Stoa CLI goes first on `PATH`, so a typed agent command
//! opens its session in the Pane ([`crate::agent_command`]).
//!
//! The directory goes first only once the user's files have run, since they commonly put their
//! own directories before the inherited `PATH`. zsh, bash and fish are supported; another shell,
//! and zsh where the system's `zshenv` chooses `ZDOTDIR`, runs as it would without Stoa.
use crate::error::DaemonResult;
use portable_pty::CommandBuilder;
use std::{
    io::Read,
    path::{Path, PathBuf},
};

/// The agent commands, as typed.
pub(crate) const SHIM_PROGRAMS: [&str; 3] = ["claude", "codex", "agy"];

/// How every agent command Stoa writes begins, by which it is told from the agent's own CLI.
const SHIM_HEADER: &str = "#!/bin/sh\n# Stoa Terminal agent command\n";

/// Whether `path` is an agent command Stoa wrote, in this Host's state or any other.
pub(crate) fn is_shim(path: &Path) -> bool {
    let mut start = [0; SHIM_HEADER.len()];
    std::fs::File::open(path)
        .and_then(|mut file| file.read_exact(&mut start))
        .is_ok_and(|()| start == *SHIM_HEADER.as_bytes())
}

/// The files a Stoa Terminal's shell starts with.
pub(crate) struct ShellIntegration {
    root: PathBuf,
}

/// The shells Stoa adds its agent commands to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Shell {
    Zsh,
    Bash,
    Fish,
}

impl Shell {
    fn of(program: &Path) -> Option<Self> {
        match program.file_name()?.to_str()? {
            // zsh reads Stoa's startup files only through ZDOTDIR, which a system zshenv that
            // chooses it would take away.
            "zsh" if !system_zdotdir() => Some(Self::Zsh),
            "bash" => Some(Self::Bash),
            "fish" => Some(Self::Fish),
            _ => None,
        }
    }
}

/// Whether the system's zshenv sets `ZDOTDIR`, as some Linux distributions do.
fn system_zdotdir() -> bool {
    ["/etc/zshenv", "/etc/zsh/zshenv"]
        .iter()
        .any(|path| std::fs::read_to_string(path).is_ok_and(|text| text.contains("ZDOTDIR")))
}

/// zsh's startup files, which zsh reads from `ZDOTDIR`. Each runs the user's file of that name,
/// from the directory the user's would be read from, and the last one zsh reads finishes.
const ZSH_FILES: [&str; 4] = [".zshenv", ".zprofile", ".zshrc", ".zlogin"];

impl ShellIntegration {
    /// Writes the integration under `state_dir`, with commands that run the `stoa` CLI.
    pub(crate) fn install(state_dir: &Path, stoa: &Path) -> DaemonResult<Self> {
        let root = state_dir.join("terminal-shell");
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin)?;
        std::fs::create_dir_all(root.join("zsh"))?;
        for program in SHIM_PROGRAMS {
            let path = bin.join(program);
            std::fs::write(
                &path,
                format!(
                    "{SHIM_HEADER}exec {} agent-shim {program} -- \"$@\"\n",
                    quoted(&stoa.to_string_lossy())
                ),
            )
            .map_err(|error| shim_error(&path, error))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))?;
            }
        }
        for name in ZSH_FILES {
            std::fs::write(root.join("zsh").join(name), zsh_file(name))?;
        }
        std::fs::write(root.join("bash-init"), BASH_INIT)?;
        std::fs::write(root.join("init.fish"), FISH_INIT)?;
        Ok(Self { root })
    }

    /// The user's login shell, starting with the integration when it is one Stoa supports.
    pub(crate) fn command(&self, shell: &Path) -> CommandBuilder {
        let kind = Shell::of(shell);
        let mut command = match kind {
            Some(Shell::Zsh) | None => CommandBuilder::new_default_prog(),
            Some(Shell::Bash) => {
                // bash reads no init file as a login shell; the init file reads what one would.
                let mut command = CommandBuilder::new(shell);
                command.arg("--init-file");
                command.arg(self.root.join("bash-init"));
                command.arg("-i");
                command
            }
            Some(Shell::Fish) => {
                let mut command = CommandBuilder::new(shell);
                command.arg("-l");
                command.arg("-C");
                command.arg(format!(
                    "source {}",
                    fish_quoted(&self.root.join("init.fish").to_string_lossy())
                ));
                command
            }
        };
        command.env("STOA_AGENT_SHIMS", self.root.join("bin"));
        if kind == Some(Shell::Zsh) {
            if let Some(user) = crate::env::zdotdir() {
                command.env("STOA_ZDOTDIR", user);
            }
            command.env("ZDOTDIR", self.root.join("zsh"));
        }
        command
    }
}

fn shim_error(path: &Path, error: std::io::Error) -> crate::error::DaemonError {
    crate::error::DaemonError::configuration(format!(
        "write the Terminal's agent command {}: {error}",
        path.display()
    ))
}

/// `value` as one single-quoted word for sh.
fn quoted(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// `value` as one single-quoted word for fish, where `\\` and `\'` are escapes.
fn fish_quoted(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "\\'"))
}

/// A zsh startup file: the user's file of the same name runs with `ZDOTDIR` as the user has it,
/// set or not, which the file may change; the last file zsh reads puts the agent commands first
/// and gives `ZDOTDIR` back to the user.
fn zsh_file(name: &str) -> String {
    let finish = match name {
        ".zshrc" => "[[ -o login ]] || __stoa_finish\n",
        ".zlogin" => "__stoa_finish\n",
        _ => "",
    };
    let define = if name == ".zshenv" {
        r#"__stoa_finish() {
  emulate -L zsh
  path=("$STOA_AGENT_SHIMS" "${(@)path:#${(b)STOA_AGENT_SHIMS}}")
  if (( ${+STOA_ZDOTDIR} )); then export ZDOTDIR="$STOA_ZDOTDIR"; else unset ZDOTDIR; fi
  unset STOA_ZDOTDIR
  unfunction __stoa_finish
}
"#
    } else {
        ""
    };
    format!(
        r#"# Stoa Terminal: runs your {name}, then Stoa's agent commands come first on PATH.
{define}__stoa_zdotdir="$ZDOTDIR"
if (( ${{+STOA_ZDOTDIR}} )); then ZDOTDIR="$STOA_ZDOTDIR"; else unset ZDOTDIR; fi
if [[ -f "${{ZDOTDIR:-$HOME}}/{name}" ]]; then source "${{ZDOTDIR:-$HOME}}/{name}"; fi
if (( ${{+ZDOTDIR}} )); then STOA_ZDOTDIR="$ZDOTDIR"; else unset STOA_ZDOTDIR; fi
ZDOTDIR="$__stoa_zdotdir"
unset __stoa_zdotdir
{finish}"#
    )
}

const BASH_INIT: &str = r#"# Stoa Terminal: reads what a login bash reads, then Stoa's agent commands come first on PATH.
if [ -r /etc/profile ]; then . /etc/profile; fi
for __stoa_profile in ~/.bash_profile ~/.bash_login ~/.profile; do
  if [ -r "$__stoa_profile" ]; then . "$__stoa_profile"; break; fi
done
unset __stoa_profile
# A login bash reads ~/.bash_logout as it exits, after any EXIT trap of the user's.
__stoa_logout() { if [ -r ~/.bash_logout ]; then . ~/.bash_logout; fi; }
eval "__stoa_trap=($(trap -p EXIT))"
# A newline ends the user's trap whatever its end: `;`, `&` or a comment.
trap "${__stoa_trap[2]:+${__stoa_trap[2]}
}__stoa_logout" EXIT
unset __stoa_trap
IFS=: read -r -a __stoa_dirs <<< "$PATH"
__stoa_path="$STOA_AGENT_SHIMS"
for __stoa_dir in ${__stoa_dirs[@]+"${__stoa_dirs[@]}"}; do
  if [ "$__stoa_dir" != "$STOA_AGENT_SHIMS" ]; then __stoa_path="$__stoa_path:$__stoa_dir"; fi
done
PATH="$__stoa_path"
unset __stoa_dirs __stoa_dir __stoa_path
"#;

const FISH_INIT: &str = r#"# Stoa Terminal: after your configuration, Stoa's agent commands come first on PATH.
set -l __stoa_kept
for __stoa_dir in $PATH
    test "$__stoa_dir" = "$STOA_AGENT_SHIMS"; or set -a __stoa_kept $__stoa_dir
end
set -gx PATH $STOA_AGENT_SHIMS $__stoa_kept
"#;

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// Runs `shell` as the Terminal would, with `script` as its command, in a home whose startup
    /// files put another directory with a `claude` first on `PATH`.
    fn run(shell: &str, home: &Path, integration: &ShellIntegration, script: &str) -> String {
        let command = integration.command(Path::new(shell));
        let mut process = std::process::Command::new(shell);
        let argv = command.get_argv();
        let args = if command.is_default_prog() {
            vec!["-l".into(), "-i".into()]
        } else {
            argv[1..].to_vec()
        };
        // With `-i`, the interactive startup files run before the command.
        process.args(args).arg("-c").arg(script);
        process
            .env("HOME", home)
            .env_remove("ZDOTDIR")
            .env_remove("STOA_ZDOTDIR");
        for (key, value) in command.iter_extra_env_as_str() {
            process.env(key, value);
        }
        let output = process.output().unwrap();
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    /// A new directory whose path has a space, as macOS's `Application Support` does.
    fn directory() -> PathBuf {
        let path = std::env::temp_dir().join(format!("stoa shell {}", uuid::Uuid::now_v7()));
        std::fs::create_dir(&path).unwrap();
        std::fs::canonicalize(path).unwrap()
    }

    /// How many directories `PATH` has with Stoa's agent commands first: as many as the user's
    /// own login zsh in `home` has without Stoa, and one more.
    fn path_length(home: &Path) -> usize {
        let output = std::process::Command::new("/bin/zsh")
            .args(["-l", "-i", "-c", "print -r -- ${#path[@]}"])
            .env("HOME", home)
            .env_remove("ZDOTDIR")
            .output()
            .unwrap();
        let length = String::from_utf8_lossy(&output.stdout)
            .trim()
            .parse::<usize>();
        length.unwrap() + 1
    }

    fn home_with_claude(rc: &str, line: &str) -> PathBuf {
        let home = directory();
        let bin = home.join("bin");
        std::fs::create_dir(&bin).unwrap();
        let claude = bin.join("claude");
        std::fs::write(&claude, "#!/bin/sh\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(home.join(rc), line).unwrap();
        home
    }

    #[test]
    fn zsh_runs_the_users_files_then_puts_the_agent_commands_first() {
        if !Path::new("/bin/zsh").exists() {
            return;
        }
        let state = directory();
        let integration = ShellIntegration::install(&state, Path::new("/opt/stoa")).unwrap();
        let home = home_with_claude(
            ".zprofile",
            "path=(~/bin $path)\nUSER_FILE=${ZDOTDIR-unset}\n",
        );
        // Word splitting, ksh arrays and an unset ZDOTDIR in the user's zshenv change nothing.
        std::fs::write(
            home.join(".zshenv"),
            "setopt SH_WORD_SPLIT KSH_ARRAYS\nunset ZDOTDIR\n",
        )
        .unwrap();
        let output = run(
            "/bin/zsh",
            &home,
            &integration,
            "print -r -- \"${commands[claude]}|$USER_FILE|${ZDOTDIR-unset}|${+STOA_ZDOTDIR}|${#path[@]}\"",
        );
        assert_eq!(
            output,
            format!(
                "{}|unset|unset|0|{}",
                state.join("terminal-shell/bin/claude").display(),
                path_length(&home)
            )
        );
        let shim = state.join("terminal-shell/bin/claude");
        assert_eq!(
            std::fs::read_to_string(&shim).unwrap(),
            "#!/bin/sh\n# Stoa Terminal agent command\nexec '/opt/stoa' agent-shim claude -- \"$@\"\n"
        );
        assert!(is_shim(&shim));
        assert!(!is_shim(&home.join("bin/claude")));
    }

    #[test]
    fn zsh_gives_back_a_zdotdir_the_user_chose() {
        if !Path::new("/bin/zsh").exists() {
            return;
        }
        let state = directory();
        let integration = ShellIntegration::install(&state, Path::new("/opt/stoa")).unwrap();
        let home = home_with_claude(".zshenv", "export ZDOTDIR=~/zsh\n");
        std::fs::create_dir(home.join("zsh")).unwrap();
        std::fs::write(home.join("zsh/.zshrc"), "USER_FILE=read\n").unwrap();
        let output = run(
            "/bin/zsh",
            &home,
            &integration,
            "print -r -- \"$USER_FILE|$ZDOTDIR\"",
        );
        assert_eq!(output, format!("read|{}", home.join("zsh").display()));
    }

    #[test]
    fn bash_reads_the_login_profile_then_puts_the_agent_commands_first() {
        if !Path::new("/bin/bash").exists() {
            return;
        }
        let state = directory();
        let integration = ShellIntegration::install(&state, Path::new("/opt/stoa")).unwrap();
        let home = home_with_claude(
            ".bash_profile",
            "PATH=~/bin:$PATH\nUSER_FILE=read\ntrap 'echo user-exit # a note' EXIT\n",
        );
        std::fs::write(home.join(".bash_logout"), "echo logout\n").unwrap();
        let output = run(
            "/bin/bash",
            &home,
            &integration,
            "echo \"$(command -v claude)|$USER_FILE\"",
        );
        assert_eq!(
            output,
            format!(
                "{}|read\nuser-exit\nlogout",
                state.join("terminal-shell/bin/claude").display()
            )
        );
    }
}
