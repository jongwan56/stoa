use std::{
    fs,
    io::{Read, Write},
    path::Path,
};

#[cfg(windows)]
#[path = "files/windows_secret.rs"]
mod windows_secret;

use crate::error::{DaemonError, DaemonResult};

pub(crate) async fn directory_missing(path: &Path) -> DaemonResult<bool> {
    match tokio::fs::metadata(path).await {
        Ok(metadata) => Ok(!metadata.is_dir()),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(true)
        }
        Err(error) => {
            Err(DaemonError::from(error).during(stoa_text::text!("daemon.pane.directoryUnchecked")))
        }
    }
}

pub fn atomic_write(path: &Path, bytes: &[u8], secret: bool) -> DaemonResult<()> {
    write_checked(path, bytes, secret, || Ok(()))
}

pub(crate) fn write_checked(
    path: &Path,
    bytes: &[u8],
    secret: bool,
    check: impl FnOnce() -> std::io::Result<()>,
) -> DaemonResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| DaemonError::installation("destination has no parent"))?;
    fs::create_dir_all(parent)?;
    let temporary = path.with_extension(format!("tmp-{}", std::process::id()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(if secret { 0o600 } else { 0o644 });
    }
    #[cfg(windows)]
    let mut file = if secret {
        windows_secret::create(&temporary)?
    } else {
        options.open(&temporary)?
    };
    #[cfg(not(windows))]
    let mut file = options.open(&temporary)?;
    let replaced = (|| {
        #[cfg(windows)]
        if secret {
            windows_secret::check(&file)?;
        }
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        check()?;
        fs::rename(&temporary, path)
    })();
    // A caller that retries, such as replacing a Host executable Windows still holds, would
    // otherwise find its own temporary file and fail with "file exists" on every attempt.
    if let Err(error) = replaced {
        let _ = fs::remove_file(&temporary);
        return Err(error.into());
    }
    #[cfg(unix)]
    if secret {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

/// Check an existing key file on its open handle before reading any key material.
pub(crate) fn read_secret(path: &Path) -> DaemonResult<Vec<u8>> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(DaemonError::configuration(
            "Host key file must be a regular file",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let metadata = file.metadata()?;
        if !metadata.is_file()
            || metadata.permissions().mode() & 0o7777 != 0o600
            || metadata.uid() != unsafe { libc::geteuid() }
        {
            return Err(DaemonError::configuration(
                "Host key file must be owned by the current user with mode 0600",
            ));
        }
    }
    #[cfg(windows)]
    windows_secret::check(&file)?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok(bytes)
}

pub fn install_current_binary(destination: &Path) -> DaemonResult<()> {
    let source = std::env::current_exe()?;
    if source == destination {
        return Ok(());
    }
    let bytes = fs::read(source)?;
    atomic_write(destination, &bytes, false)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(destination, fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub fn install_host_binary_if_missing(destination: &Path) -> DaemonResult<()> {
    if destination.is_file() {
        return Ok(());
    }
    install_current_binary(destination)
}

#[cfg(windows)]
pub fn install_windows_gui_copy(source: &Path, destination: &Path) -> DaemonResult<()> {
    let desired = windows_gui_binary(fs::read(source)?)?;
    if fs::read(destination).ok().as_deref() == Some(desired.as_slice()) {
        return Ok(());
    }
    atomic_write(destination, &desired, false)
}

#[cfg(any(windows, test))]
fn windows_gui_binary(mut binary: Vec<u8>) -> DaemonResult<Vec<u8>> {
    const PE_OFFSET_OFFSET: usize = 0x3c;
    const OPTIONAL_HEADER_OFFSET: usize = 24;
    const SUBSYSTEM_OFFSET: usize = 68;
    const WINDOWS_GUI: u16 = 2;
    const WINDOWS_CONSOLE: u16 = 3;

    let invalid = || DaemonError::installation("binary is not a supported Windows PE executable");
    if binary.get(..2) != Some(b"MZ") {
        return Err(invalid());
    }
    let pe_offset = binary
        .get(PE_OFFSET_OFFSET..PE_OFFSET_OFFSET + 4)
        .and_then(|bytes| bytes.try_into().ok())
        .map(u32::from_le_bytes)
        .and_then(|offset| usize::try_from(offset).ok())
        .ok_or_else(&invalid)?;
    if binary.get(pe_offset..pe_offset.saturating_add(4)) != Some(b"PE\0\0") {
        return Err(invalid());
    }
    let optional_header = pe_offset
        .checked_add(OPTIONAL_HEADER_OFFSET)
        .ok_or_else(&invalid)?;
    let magic = binary
        .get(optional_header..optional_header.saturating_add(2))
        .and_then(|bytes| bytes.try_into().ok())
        .map(u16::from_le_bytes)
        .ok_or_else(&invalid)?;
    if !matches!(magic, 0x10b | 0x20b) {
        return Err(invalid());
    }
    let subsystem_offset = optional_header
        .checked_add(SUBSYSTEM_OFFSET)
        .ok_or_else(&invalid)?;
    let subsystem_bytes = binary
        .get_mut(subsystem_offset..subsystem_offset.saturating_add(2))
        .ok_or_else(&invalid)?;
    let subsystem = u16::from_le_bytes(subsystem_bytes.try_into().map_err(|_| invalid())?);
    if !matches!(subsystem, WINDOWS_GUI | WINDOWS_CONSOLE) {
        return Err(invalid());
    }
    subsystem_bytes.copy_from_slice(&WINDOWS_GUI.to_le_bytes());
    Ok(binary)
}

/// Prepare the replacement binary during a non-Windows Daemon upgrade.
#[cfg(not(windows))]
pub fn prepare_daemon_signature(path: &Path) {
    prepare_signature(path, DAEMON_IDENTIFIER, "Daemon");
}

/// Signs the Daemon's stable binary for an install, failing when the identity it has cannot sign,
/// as when the login keychain is locked. Returns whether a local identity signed it.
pub fn sign_daemon_binary(path: &Path) -> DaemonResult<bool> {
    stabilize_signature(path, DAEMON_IDENTIFIER)
}

/// What `codesign` says when macOS would not let it use the signing key in the login keychain:
/// the keychain is locked, as in an SSH session, or cannot ask for the password.
#[cfg(target_os = "macos")]
fn keychain_refused(stderr: &str) -> bool {
    stderr.contains("errSecInternalComponent") || stderr.contains("User interaction is not allowed")
}

/// A failed `codesign`, explained when it is the keychain that refused.
#[cfg(target_os = "macos")]
fn codesign_failure(action: &str, stderr: &[u8]) -> DaemonError {
    let stderr = String::from_utf8_lossy(stderr);
    if keychain_refused(&stderr) {
        return DaemonError::installation(KEYCHAIN_UNAVAILABLE);
    }
    DaemonError::installation(format!("could not {action}: {}", stderr.trim()))
}

/// Why signing failed when the login keychain cannot be used, and what to do.
#[cfg(target_os = "macos")]
pub(crate) const KEYCHAIN_UNAVAILABLE: &str = "macOS did not let Stoa use its code-signing certificate in your login keychain, which happens when the keychain is locked, as in an SSH session. Run the install in Terminal on this Mac, or unlock the keychain first with `security unlock-keychain`, then install again.";

/// macOS keys file permissions to a code signature. A stable local identity lets them survive
/// replacing the binary; an ad-hoc signature changes with every build.
#[cfg(not(windows))]
fn prepare_signature(path: &Path, identifier: &str, name: &str) {
    match stabilize_signature(path, identifier) {
        Ok(true) => {}
        Ok(false) => eprintln!(
            "Warning: macOS has no local code-signing identity; {name} file permissions may need approval again after its binary is replaced."
        ),
        Err(error) => {
            eprintln!("Warning: {name} could not receive a stable local code signature: {error}")
        }
    }
}

fn stabilize_signature(path: &Path, identifier: &str) -> DaemonResult<bool> {
    #[cfg(target_os = "macos")]
    {
        stabilize_macos_signature(path, identifier)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (path, identifier);
        Ok(true)
    }
}

const DAEMON_IDENTIFIER: &str = concat!(stoa_distribution::app_id!(), ".daemon");
/// The bundle identifier of every macOS Host bundle, the Daemon's, the Terminal Host's and each
/// Agent Host slot's, which their signatures carry too. Not the Desktop app's, whose permissions
/// are its own.
#[cfg(target_os = "macos")]
pub(crate) const HOST_IDENTIFIER: &str = concat!(stoa_distribution::app_id!(), ".host");

/// Signs a Host bundle that nothing runs yet, in place. What a Host starts inherits its macOS
/// privacy grants, and macOS matches a bundle's grants by its identifier and designated
/// requirement. Signed by Stoa's local identity, the requirement holds for every Host and every
/// later build: one approval lasts. Without that identity the bundle is signed ad hoc, whose
/// requirement is this build's code hash: Hosts running the same build share an approval, a new
/// build is asked again. Returns whether the local identity signed it.
#[cfg(target_os = "macos")]
pub fn sign_host_bundle(bundle: &Path) -> DaemonResult<bool> {
    let identity = stoa_signing_identity()?;
    let output = crate::process::command("/usr/bin/codesign")
        .args(["--force", "--sign", identity.as_deref().unwrap_or("-")])
        .args(["--identifier", HOST_IDENTIFIER])
        .args(["--timestamp=none"])
        .arg(bundle)
        .output()?;
    if !output.status.success() {
        return Err(codesign_failure("sign a Host bundle", &output.stderr));
    }
    if identity.is_none() {
        return Ok(false);
    }
    if !has_stable_requirement(bundle, HOST_IDENTIFIER) {
        return Err(DaemonError::installation(
            "the local code signature did not produce a stable designated requirement",
        ));
    }
    Ok(true)
}

#[cfg(target_os = "macos")]
fn stabilize_macos_signature(path: &Path, identifier: &str) -> DaemonResult<bool> {
    if has_stable_requirement(path, identifier) {
        return Ok(true);
    }
    let Some(identity) = stoa_signing_identity()? else {
        return Ok(false);
    };
    let temporary = path.with_extension(format!(
        "codesign-{}-{}",
        std::process::id(),
        rand::random::<u64>()
    ));
    let mut cleanup = TemporaryFile(Some(temporary.clone()));
    fs::copy(path, &temporary)?;
    let output = crate::process::command("/usr/bin/codesign")
        .args(["--force", "--sign", &identity])
        .args(["--identifier", identifier])
        .args(["--timestamp=none"])
        .arg(&temporary)
        .output()?;
    if !output.status.success() {
        return Err(codesign_failure(
            "apply the local code signature",
            &output.stderr,
        ));
    }
    if !has_stable_requirement(&temporary, identifier) {
        return Err(DaemonError::installation(
            "the local code signature did not produce a stable designated requirement",
        ));
    }
    fs::rename(&temporary, path)?;
    cleanup.0 = None;
    Ok(true)
}

#[cfg(target_os = "macos")]
fn has_stable_requirement(path: &Path, identifier: &str) -> bool {
    let Ok(output) = crate::process::command("/usr/bin/codesign")
        .args(["--display", "--requirements", "-"])
        .arg(path)
        .output()
    else {
        return false;
    };
    output.status.success()
        && output_has_stable_requirement(&output.stdout, &output.stderr, identifier)
}

#[cfg(target_os = "macos")]
fn output_has_stable_requirement(stdout: &[u8], stderr: &[u8], identifier: &str) -> bool {
    stable_requirement(&String::from_utf8_lossy(stdout), identifier)
        || stable_requirement(&String::from_utf8_lossy(stderr), identifier)
}

#[cfg(target_os = "macos")]
fn stable_requirement(requirement: &str, identifier: &str) -> bool {
    requirement.contains(&format!("identifier \"{identifier}\"")) && !requirement.contains("cdhash")
}

/// The name of the identity `create_local_signing_identity` makes, the only one Stoa signs with.
#[cfg(target_os = "macos")]
const STOA_IDENTITY: &str = "Stoa Local Code Signing";

/// Stoa's code-signing identity, if the keychains hold one that can sign. Another identity there
/// belongs to something else and never signs Stoa. Stoa's is self-signed and nobody marks it
/// trusted: a requirement only consults trust settings when it says `trusted`, and the one
/// `codesign` makes for it names the certificate's hash, so it serves without them.
#[cfg(target_os = "macos")]
pub(crate) fn stoa_signing_identity() -> DaemonResult<Option<String>> {
    let output = crate::process::command("/usr/bin/security")
        .args(["find-identity", "-p", "codesigning"])
        .output()?;
    if !output.status.success() {
        return Err(DaemonError::installation(format!(
            "could not inspect local code-signing identities: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    Ok(
        parse_code_signing_identities(&String::from_utf8_lossy(&output.stdout))
            .into_iter()
            .next(),
    )
}

/// Reads `security find-identity` without `-v`, which lists every identity, each with what makes
/// it invalid, and then the valid ones again.
#[cfg(target_os = "macos")]
fn parse_code_signing_identities(output: &str) -> Vec<String> {
    let mut identities = output
        .lines()
        .filter_map(|line| {
            let (_, rest) = line.trim().split_once(')')?;
            let (hash, rest) = rest.trim().split_once(' ')?;
            let (name, problem) = rest.trim().strip_prefix('"')?.rsplit_once('"')?;
            let usable =
                name == STOA_IDENTITY && matches!(problem.trim(), "" | "(CSSMERR_TP_NOT_TRUSTED)");
            (usable && hash.len() == 40 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
                .then(|| hash.to_owned())
        })
        .collect::<Vec<_>>();
    identities.sort();
    identities.dedup();
    identities
}

/// The certificate `create_local_signing_identity` makes: self-signed, for code signing only,
/// valid for 20 years.
#[cfg(target_os = "macos")]
const STOA_IDENTITY_REQUEST: &str = "[req]
distinguished_name = name
prompt = no
x509_extensions = extensions
[name]
CN = Stoa Local Code Signing
O = Stoa Daemon
[extensions]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
subjectKeyIdentifier = hash
";

#[cfg(target_os = "macos")]
const STOA_IDENTITY_DAYS: &str = "7300";

/// Makes the identity "Stoa Local Code Signing" in `keychain`, the default keychain when
/// `None`: a private key generated here and imported so that it cannot be exported, which
/// `/usr/bin/codesign` may use without asking, and a self-signed code-signing certificate for it.
/// The key passes between the tools through pipes and is never written to a file. Nothing is
/// marked trusted, which would need the person's authorization. A certificate whose key could not
/// be imported is removed again. Only an install a person runs calls this.
#[cfg(target_os = "macos")]
pub(crate) fn create_local_signing_identity(keychain: Option<&Path>) -> DaemonResult<()> {
    let generated = run_with_input(
        crate::process::command("/usr/bin/openssl")
            .args(["req", "-x509", "-newkey", "rsa:3072", "-nodes"])
            .args(["-keyout", "/dev/stdout", "-days", STOA_IDENTITY_DAYS])
            .args(["-config", "/dev/stdin"]),
        STOA_IDENTITY_REQUEST.as_bytes(),
        "generate the certificate",
    )?;
    let generated = String::from_utf8_lossy(&generated);
    let pem = |label: &str| {
        let begin = format!("-----BEGIN {label}-----");
        let end = format!("-----END {label}-----");
        let start = generated.find(&begin)?;
        let stop = generated[start..].find(&end)? + start + end.len();
        Some(format!("{}\n", &generated[start..stop]))
    };
    let (Some(key), Some(certificate)) = (pem("PRIVATE KEY"), pem("CERTIFICATE")) else {
        return Err(DaemonError::installation(
            "openssl did not produce a key and certificate",
        ));
    };
    let import = |kind: &str, bytes: &[u8]| {
        let mut command = crate::process::command("/usr/bin/security");
        command.args(["import", "/dev/stdin", "-t", kind]);
        if let Some(keychain) = keychain {
            command.arg("-k").arg(keychain);
        }
        if kind == "priv" {
            command.args(["-x", "-T", "/usr/bin/codesign"]);
        }
        run_with_input(&mut command, bytes, &format!("import the {kind} item"))
    };
    import("cert", certificate.as_bytes())?;
    if let Err(error) = import("priv", key.as_bytes()) {
        let mut command = crate::process::command("/usr/bin/security");
        command.args(["delete-certificate", "-c", STOA_IDENTITY]);
        if let Some(keychain) = keychain {
            command.arg(keychain);
        }
        let _ = command.output();
        return Err(error);
    }
    Ok(())
}

/// Runs `command` with `input` on its stdin and returns its stdout.
#[cfg(target_os = "macos")]
fn run_with_input(
    command: &mut std::process::Command,
    input: &[u8],
    action: &str,
) -> DaemonResult<Vec<u8>> {
    use std::process::Stdio;

    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().expect("stdin is piped");
    let input = input.to_vec();
    let writer = std::thread::spawn(move || stdin.write_all(&input));
    let output = child.wait_with_output()?;
    let written = writer
        .join()
        .map_err(|_| DaemonError::installation(format!("could not {action}")))?;
    if !output.status.success() {
        return Err(DaemonError::installation(format!(
            "could not {action}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    written?;
    Ok(output.stdout)
}

#[cfg(target_os = "macos")]
struct TemporaryFile(Option<std::path::PathBuf>);

#[cfg(target_os = "macos")]
impl Drop for TemporaryFile {
    fn drop(&mut self) {
        if let Some(path) = &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn secret_file_replacement_and_existing_permissions() {
        let root = std::env::temp_dir().join(format!("stoa-key-acl-{}", uuid::Uuid::now_v7()));
        let key = root.join("host-keys.json");
        super::atomic_write(&key, b"first", true).unwrap();
        super::atomic_write(&key, b"next", true).unwrap();
        assert_eq!(super::read_secret(&key).unwrap(), b"next");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&key, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(super::read_secret(&key).is_err());
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    use super::*;

    fn console_pe() -> Vec<u8> {
        let mut binary = vec![0; 0x100];
        binary[..2].copy_from_slice(b"MZ");
        binary[0x3c..0x40].copy_from_slice(&0x80_u32.to_le_bytes());
        binary[0x80..0x84].copy_from_slice(b"PE\0\0");
        binary[0x98..0x9a].copy_from_slice(&0x20b_u16.to_le_bytes());
        binary[0xdc..0xde].copy_from_slice(&3_u16.to_le_bytes());
        binary
    }

    #[test]
    fn a_failed_replacement_leaves_no_temporary_file_for_the_retry() {
        let root = std::env::temp_dir().join(format!("stoa-atomic-{}", uuid::Uuid::now_v7()));
        let destination = root.join("stoa-agent-host.exe");
        // A destination that cannot be replaced yet, like an executable Windows still holds.
        fs::create_dir_all(destination.join("busy")).unwrap();
        assert!(atomic_write(&destination, b"new", false).is_err());
        let temporary = destination.with_extension(format!("tmp-{}", std::process::id()));
        assert!(!temporary.exists());
        fs::remove_dir_all(&destination).unwrap();
        atomic_write(&destination, b"new", false).unwrap();
        assert_eq!(fs::read(&destination).unwrap(), b"new");
        // Lose the staged file after syncing it, so the rename itself fails.
        assert!(
            write_checked(&destination, b"lost", false, || fs::remove_file(&temporary)).is_err()
        );
        assert_eq!(fs::read(&destination).unwrap(), b"new");
        atomic_write(&destination, b"replacement", false).unwrap();
        assert_eq!(fs::read(&destination).unwrap(), b"replacement");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn windows_gui_copy_changes_only_the_pe_subsystem() {
        let original = console_pe();
        let updated = windows_gui_binary(original.clone()).unwrap();
        assert_eq!(&updated[0xdc..0xde], &2_u16.to_le_bytes());
        assert_eq!(&updated[..0xdc], &original[..0xdc]);
        assert_eq!(&updated[0xde..], &original[0xde..]);
        assert_eq!(windows_gui_binary(updated.clone()).unwrap(), updated);
    }

    #[test]
    fn windows_gui_copy_rejects_non_pe_input() {
        let error = windows_gui_binary(b"not a PE file".to_vec()).unwrap_err();
        assert!(error.to_string().contains("Windows PE executable"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_gui_copy_rewrites_a_real_executable() {
        let source = std::env::current_exe().unwrap();
        let destination =
            std::env::temp_dir().join(format!("stoa-gui-copy-test-{}.exe", uuid::Uuid::now_v7()));
        install_windows_gui_copy(&source, &destination).unwrap();
        let original = fs::read(&source).unwrap();
        let installed = fs::read(&destination).unwrap();
        assert_ne!(installed, original);
        assert_eq!(installed, windows_gui_binary(original).unwrap());
        let output = std::process::Command::new(&destination)
            .arg("--list")
            .output()
            .unwrap();
        assert!(output.status.success());
        fs::remove_file(destination).unwrap();
    }
}

#[cfg(all(test, target_os = "macos"))]
mod macos_tests {
    use super::*;

    #[test]
    fn stable_requirement_needs_the_identifier_and_a_signer() {
        let terminal = concat!(stoa_distribution::app_id!(), ".terminal-host");
        let signed_as = |identifier: &str| {
            format!("designated => identifier \"{identifier}\" and certificate root = H\"abc\"")
        };
        assert!(stable_requirement(&signed_as(terminal), terminal));
        assert!(!stable_requirement(
            "designated => cdhash H\"abc\"",
            terminal
        ));
        assert!(!stable_requirement(&signed_as(DAEMON_IDENTIFIER), terminal));
        assert!(stable_requirement(
            &signed_as(DAEMON_IDENTIFIER),
            DAEMON_IDENTIFIER
        ));
        assert!(!stable_requirement(&signed_as(terminal), HOST_IDENTIFIER));
        assert!(output_has_stable_requirement(
            signed_as(terminal).as_bytes(),
            b"Executable=/tmp/stoa-terminal-host",
            terminal
        ));
        assert!(output_has_stable_requirement(
            b"",
            signed_as(terminal).as_bytes(),
            terminal
        ));
    }

    /// A keychain that would not let `codesign` use the key says why and what to do, rather than
    /// `codesign`'s own words.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_locked_keychain_is_explained() {
        let locked = codesign_failure(
            "sign a Host bundle",
            b"/tmp/Stoa Daemon.app: errSecInternalComponent\n",
        );
        assert_eq!(
            locked.to_string(),
            DaemonError::installation(KEYCHAIN_UNAVAILABLE).to_string()
        );
        let other = codesign_failure("sign a Host bundle", b"no such file\n");
        assert!(
            other
                .to_string()
                .contains("could not sign a Host bundle: no such file")
        );
    }

    /// Another identity in the keychain belongs to something else and never signs Stoa.
    #[test]
    fn only_stoas_own_identity_signs() {
        let identities = parse_code_signing_identities(
            "Policy: Code Signing\n\
             \x20 Matching identities\n\
             \x20 1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA \"Apple Development\"\n\
             \x20 2) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB \"Jamie Local Code Signing\"\n\
             \x20 3) CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC \"Stoa Local Code Signing\"\n\
             \x20    3 identities found\n\n\
             \x20 Valid identities only\n\
             \x20 1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA \"Apple Development\"\n\
             \x20 2) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB \"Jamie Local Code Signing\"\n\
             \x20 3) CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC \"Stoa Local Code Signing\"\n\
             \x20    3 valid identities found\n",
        );
        assert_eq!(identities, ["CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC"]);
    }

    /// Stoa's own certificate serves untrusted, as `security` lists the one an install makes; an
    /// expired one does not.
    #[test]
    fn stoas_own_identity_serves_untrusted() {
        let identities = parse_code_signing_identities(
            "Policy: Code Signing\n\
             \x20 Matching identities\n\
             \x20 1) 97B8BFF29B6167B1FECDE65D4B4DC9BC632067D1 \"Stoa Local Code Signing\" (CSSMERR_TP_NOT_TRUSTED)\n\
             \x20 2) DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD \"Another Local Code Signing\" (CSSMERR_TP_NOT_TRUSTED)\n\
             \x20 3) EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE \"Stoa Local Code Signing\" (CSSMERR_TP_CERT_EXPIRED)\n\
             \x20    3 identities found\n\n\
             \x20 Valid identities only\n\
             \x20    0 valid identities found\n",
        );
        assert_eq!(identities, ["97B8BFF29B6167B1FECDE65D4B4DC9BC632067D1"]);
        assert!(parse_code_signing_identities("     0 identities found\n").is_empty());
    }

    /// The identity an install makes signs with a stable requirement and without asking.
    /// Ignored because it makes a keychain: a throwaway one in a temporary directory, never on
    /// the search list, removed afterwards. `cargo test -p stoa-daemon --lib -- --ignored
    /// a_created_identity_signs`.
    #[test]
    #[ignore = "creates a temporary macOS keychain via /usr/bin/security"]
    fn a_created_identity_signs_with_a_stable_requirement() {
        let root =
            std::env::temp_dir().join(format!("stoa-identity-{}", uuid::Uuid::now_v7().simple()));
        fs::create_dir_all(&root).unwrap();
        let keychain = root.join("test.keychain-db");
        let security = |args: &[&str]| {
            let output = std::process::Command::new("/usr/bin/security")
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "{args:?}: {output:?}");
            String::from_utf8_lossy(&output.stdout).into_owned()
        };
        let path = keychain.to_str().unwrap();
        security(&["create-keychain", "-p", "test", path]);
        security(&["unlock-keychain", "-p", "test", path]);
        create_local_signing_identity(Some(&keychain)).unwrap();
        let identities =
            parse_code_signing_identities(&security(&["find-identity", "-p", "codesigning", path]));
        assert_eq!(identities.len(), 1);
        let binary = root.join("signed");
        fs::copy("/usr/bin/true", &binary).unwrap();
        let output = std::process::Command::new("/usr/bin/codesign")
            .args(["--force", "--keychain", path, "--sign", &identities[0]])
            .args(["--identifier", HOST_IDENTIFIER, "--timestamp=none"])
            .arg(&binary)
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert!(has_stable_requirement(&binary, HOST_IDENTIFIER));
        security(&["delete-keychain", path]);
        fs::remove_dir_all(root).unwrap();
    }
}
