// Uploaded attachment checks. Only verified Host-local descriptors cross the local wire;
// the provider adapter builds the agent prompt from them.
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use stoa_protocol::AgentAttachment;
use tokio::{fs, io::AsyncReadExt};

use crate::error::{DaemonError, DaemonResult};

const IMAGE_TYPES: &[&str] = &["image/png", "image/jpeg", "image/gif", "image/webp"];

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProviderAttachment {
    pub attachment: AgentAttachment,
    pub path: PathBuf,
}

pub(crate) fn native_image(mime: &str) -> bool {
    IMAGE_TYPES.contains(&mime)
}

fn invalid(message: &str) -> DaemonError {
    DaemonError::AttachmentInput(message.to_owned())
}

fn unreadable(error: std::io::Error) -> DaemonError {
    DaemonError::from(error).during(stoa_text::text!("daemon.attachment.unreadable"))
}

impl ProviderAttachment {
    pub async fn check(&self) -> DaemonResult<()> {
        let metadata = match fs::symlink_metadata(&self.path).await {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(invalid(&stoa_text::text!("daemon.attachment.missing")));
            }
            metadata => metadata.map_err(unreadable)?,
        };
        if !self.path.is_absolute() || !metadata.is_file() || metadata.len() != self.attachment.size
        {
            return Err(invalid(&stoa_text::text!("daemon.attachment.missing")));
        }
        let mut file = fs::File::open(&self.path)
            .await
            .map_err(unreadable)?
            .take(self.attachment.size.saturating_add(1));
        let mut hasher = Sha256::new();
        let mut buffer = [0_u8; 64 * 1024];
        loop {
            let read = file.read(&mut buffer).await.map_err(unreadable)?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
        }
        let checksum = hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        if checksum != self.attachment.sha256.to_ascii_lowercase() {
            return Err(invalid(&stoa_text::text!("daemon.attachment.changed")));
        }
        Ok(())
    }
}
