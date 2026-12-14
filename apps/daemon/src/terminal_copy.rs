use std::io::{IsTerminal, Read, Write};

use base64::{Engine, engine::general_purpose::STANDARD};
use stoa_daemon::error::{DaemonError, DaemonResult};

const MAX_BYTES: usize = 1024 * 1024;

pub fn copy_stdin() -> DaemonResult<()> {
    if std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        return Err(DaemonError::Configuration(
            "Pipe UTF-8 text into stoa copy inside a terminal (for example: cat file.txt | stoa copy)".into(),
        ));
    }
    let mut bytes = Vec::new();
    std::io::stdin()
        .take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    let sequence = encode_copy(&bytes)?;
    let mut output = std::io::stdout().lock();
    output.write_all(sequence.as_bytes())?;
    output.flush()?;
    Ok(())
}

fn encode_copy(bytes: &[u8]) -> DaemonResult<String> {
    if bytes.len() > MAX_BYTES || std::str::from_utf8(bytes).is_err() {
        return Err(DaemonError::Configuration(
            "Clipboard input must be UTF-8 text of at most 1 MiB".into(),
        ));
    }
    Ok(format!("\x1b]52;c;{}\x07", STANDARD.encode(bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_unicode_newlines_and_empty_input() {
        for text in ["한글 👋\nsecond line\n", ""] {
            let sequence = encode_copy(text.as_bytes()).unwrap();
            assert_eq!(sequence, format!("\x1b]52;c;{}\x07", STANDARD.encode(text)));
        }
        assert!(encode_copy(&[0xff]).is_err());
        assert!(encode_copy(&vec![b'a'; MAX_BYTES + 1]).is_err());
    }
}
