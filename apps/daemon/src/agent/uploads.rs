//! Attachment uploads: staged chunk by chunk, checked against their checksum and kept as the
//! user's files under the uploads root (`~/.stoa/uploads`), where the agent reads them as it
//! would a file the user named in a terminal. The Daemon never deletes a kept upload.
use super::*;

const ATTACHMENT_CHUNK_BYTES: usize = 64 * 1024;
/// The uploads root's directory of unfinished uploads, emptied when the Daemon starts.
pub(super) const STAGING: &str = ".staging";
/// About as long as a kept file name gets, leaving room for the rest of its path.
const STORED_NAME_BYTES: usize = 150;

/// An upload whose bytes the Host could not store names that, with the system's own text after it.
pub(super) fn unsaved(error: DaemonError) -> DaemonError {
    error.during(stoa_text::text!("daemon.attachment.unsaved"))
}

pub(super) struct UploadState {
    pub(super) pane_id: PaneId,
    pub(super) attempt_id: Uuid,
    pub(super) attachment: AgentAttachment,
    pub(super) path: PathBuf,
    pub(super) received: u64,
}

impl AgentManager {
    pub(super) async fn upload_start(
        &self,
        pane_id: PaneId,
        attempt_id: Uuid,
        attachment: AgentAttachment,
    ) -> DaemonResult<u64> {
        if attachment.sha256.len() != 64
            || !attachment
                .sha256
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(DaemonError::configuration("invalid attachment metadata"));
        }
        if !self.runtimes.lock().await.contains_key(&pane_id)
            && !self
                .work_attachments
                .lock()
                .await
                .keys()
                .any(|(pane, _)| *pane == pane_id)
        {
            return Err(unknown_pane());
        }
        // Only a reconnect of the very same upload can continue its staged prefix.
        if let Some(upload) = self.staging.lock().await.get(&attachment.id) {
            if upload.pane_id != pane_id || upload.attachment != attachment {
                return Err(DaemonError::configuration("attachment ID already in use"));
            }
            if upload.attempt_id == attempt_id {
                return Ok(upload.received);
            }
        }
        let staging_root = self.uploads_root.join(STAGING);
        create_private_dirs(&self.uploads_root, &staging_root).await?;
        let path = staging_root.join(format!("{}-{attempt_id}.part", attachment.id));
        fs::File::create(&path).await?;
        #[cfg(unix)]
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
        let previous = self.staging.lock().await.insert(
            attachment.id,
            UploadState {
                pane_id,
                attempt_id,
                attachment,
                path: path.clone(),
                received: 0,
            },
        );
        if let Some(previous) = previous
            && previous.path != path
        {
            let _ = fs::remove_file(previous.path).await;
        }
        Ok(0)
    }

    pub(super) async fn upload_chunk(
        &self,
        pane_id: PaneId,
        attempt_id: Uuid,
        file_id: Uuid,
        offset: u64,
        data: String,
    ) -> DaemonResult<()> {
        let bytes = BASE64
            .decode(data)
            .map_err(|_| DaemonError::configuration("invalid attachment chunk"))?;
        if bytes.is_empty() || bytes.len() > ATTACHMENT_CHUNK_BYTES {
            return Err(DaemonError::configuration("invalid attachment chunk size"));
        }
        let path = {
            let staging = self.staging.lock().await;
            let upload = staging
                .get(&file_id)
                .ok_or_else(|| DaemonError::configuration("unknown attachment upload"))?;
            if upload.pane_id != pane_id
                || upload.attempt_id != attempt_id
                || upload.received != offset
                || upload.received + bytes.len() as u64 > upload.attachment.size
            {
                return Err(DaemonError::configuration(
                    "attachment chunk is out of order",
                ));
            }
            upload.path.clone()
        };
        let mut file = fs::OpenOptions::new().append(true).open(path).await?;
        file.write_all(&bytes).await?;
        file.flush().await?;
        // Never advertise bytes until the write has succeeded.
        let mut staging = self.staging.lock().await;
        let upload = staging
            .get_mut(&file_id)
            .filter(|upload| upload.attempt_id == attempt_id && upload.received == offset)
            .ok_or_else(|| DaemonError::configuration("attachment upload changed"))?;
        upload.received += bytes.len() as u64;
        Ok(())
    }

    pub(super) async fn upload_complete(
        &self,
        pane_id: PaneId,
        client_attachment_id: Uuid,
        operation_id: Uuid,
        attempt_id: Uuid,
        file_id: Uuid,
    ) -> DaemonResult<()> {
        let upload = self
            .staging
            .lock()
            .await
            .remove(&file_id)
            .ok_or_else(|| DaemonError::configuration("unknown attachment upload"))?;
        if upload.pane_id != pane_id
            || upload.attempt_id != attempt_id
            || upload.received != upload.attachment.size
        {
            let _ = fs::remove_file(upload.path).await;
            return Err(DaemonError::configuration(
                "attachment upload is incomplete",
            ));
        }
        let mut file = fs::File::open(&upload.path).await?;
        let mut hasher = Sha256::new();
        let mut buffer = vec![0_u8; ATTACHMENT_CHUNK_BYTES];
        loop {
            let read = file.read(&mut buffer).await?;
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
        if checksum != upload.attachment.sha256.to_ascii_lowercase() {
            let _ = fs::remove_file(upload.path).await;
            return Err(DaemonError::configuration("attachment checksum mismatch"));
        }
        if let Some((existing, _)) = db::load_agent_attachment(&self.pool, pane_id, file_id).await?
        {
            let _ = fs::remove_file(upload.path).await;
            if existing.sha256 != checksum || existing.size != upload.attachment.size {
                return Err(DaemonError::configuration("attachment ID already exists"));
            }
            self.emit(AgentDaemonMessage::AttachmentReady {
                pane_id,
                attachment_id: client_attachment_id,
                operation_id,
                attachment: existing,
            });
            return Ok(());
        }
        let directory = self
            .uploads_root
            .join(jiff::Zoned::now().strftime("%Y-%m-%d").to_string())
            .join(file_id.to_string());
        create_private_dirs(&self.uploads_root, &directory).await?;
        let final_path = directory.join(stored_name(&upload.attachment.name));
        fs::rename(&upload.path, &final_path).await?;
        let mut attachment = upload.attachment;
        let saved = async {
            attachment.mime = detect_mime(&final_path, &attachment.mime).await?;
            db::save_agent_attachment(&self.pool, pane_id, &attachment, &final_path).await
        }
        .await;
        if let Err(error) = saved {
            // Not kept yet: nothing names this file.
            let _ = fs::remove_dir_all(&directory).await;
            return Err(error);
        }
        self.emit(AgentDaemonMessage::AttachmentReady {
            pane_id,
            attachment_id: client_attachment_id,
            operation_id,
            attachment,
        });
        Ok(())
    }
}

/// Creates `directory` and the directories between it and `root`, readable only by the user.
async fn create_private_dirs(root: &Path, directory: &Path) -> DaemonResult<()> {
    fs::create_dir_all(directory).await?;
    #[cfg(unix)]
    for path in directory
        .ancestors()
        .take_while(|path| path.starts_with(root))
    {
        std::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    let _ = root;
    Ok(())
}

/// The name an upload is kept under: the user's file name, made valid on every Host's file
/// system. Path separators, control characters and `<>:"|?*` become `_`; trailing dots and
/// spaces go; a name Windows reserves for a device gets a leading `_`; and a long name is cut to
/// about 150 bytes, keeping its extension.
fn stored_name(name: &str) -> String {
    let replaced = name
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect::<String>();
    let trimmed = replaced.trim_end_matches(['.', ' ']);
    let mut name = if trimmed.len() > STORED_NAME_BYTES {
        let extension = trimmed
            .rfind('.')
            .filter(|&dot| dot > 0 && trimmed.len() - dot <= 32)
            .map_or("", |dot| &trimmed[dot..]);
        let stem = &trimmed[..trimmed.len() - extension.len()];
        let mut end = STORED_NAME_BYTES - extension.len();
        while !stem.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}{extension}", stem[..end].trim_end_matches(['.', ' ']))
    } else {
        trimmed.to_owned()
    };
    if name.is_empty() {
        name = "upload".to_owned();
    }
    let device = name.split('.').next().unwrap_or_default().trim_end();
    let reserved = ["CON", "PRN", "AUX", "NUL"]
        .iter()
        .any(|reserved| device.eq_ignore_ascii_case(reserved))
        || device.char_indices().nth(3).is_some_and(|(index, digit)| {
            (device[..index].eq_ignore_ascii_case("COM")
                || device[..index].eq_ignore_ascii_case("LPT"))
                && device[index..].chars().count() == 1
                && (digit.is_ascii_digit() || matches!(digit, '¹' | '²' | '³'))
        });
    if reserved {
        name.insert(0, '_');
    }
    name
}

pub(super) async fn detect_mime(path: &Path, declared: &str) -> DaemonResult<String> {
    let mut file = fs::File::open(path).await?;
    let mut header = [0_u8; 16];
    let read = file.read(&mut header).await?;
    let header = &header[..read];
    let detected = if header.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if header.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if header.len() >= 12 && &header[..4] == b"RIFF" && &header[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    };
    // Unrecognized formats remain attachable as files. Do not claim a native
    // raster image when its signature is absent (including empty image files).
    let fallback = if declared.is_empty() || crate::agent_attachments::native_image(declared) {
        "application/octet-stream"
    } else {
        declared
    };
    Ok(detected.unwrap_or(fallback).to_owned())
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_manager;
    use super::*;

    #[tokio::test]
    async fn mime_detection_preserves_unknown_formats_without_rejecting_empty_images() {
        let root = std::env::temp_dir().join(format!("stoa-mime-{}", Uuid::now_v7()));
        fs::write(&root, b"<svg/>").await.unwrap();
        assert_eq!(
            detect_mime(&root, "image/svg+xml").await.unwrap(),
            "image/svg+xml"
        );
        fs::write(&root, b"").await.unwrap();
        assert_eq!(
            detect_mime(&root, "image/png").await.unwrap(),
            "application/octet-stream"
        );
        fs::remove_file(root).await.unwrap();
    }

    #[tokio::test]
    async fn attachment_upload_accepts_empty_files_long_names_and_more_than_two_hundred_files() {
        let manager = test_manager().await;
        let pane = PaneId::new();
        manager
            .insert_runtime(pane, "codex".into(), "upload-test".into())
            .await;
        for _ in 0..201 {
            let id = Uuid::now_v7();
            let attempt = Uuid::now_v7();
            let attachment = AgentAttachment {
                id,
                name: "한".repeat(300),
                mime: "application/octet-stream".into(),
                size: 0,
                sha256: Sha256::digest([])
                    .iter()
                    .map(|byte| format!("{byte:02x}"))
                    .collect(),
            };
            manager
                .upload_start(pane, attempt, attachment.clone())
                .await
                .unwrap();
            manager
                .upload_complete(pane, Uuid::now_v7(), Uuid::now_v7(), attempt, id)
                .await
                .unwrap();
            let (stored, path) = db::load_agent_attachment(&manager.pool, pane, id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(stored, attachment);
            assert!(path.file_name().unwrap().len() <= STORED_NAME_BYTES);
        }
        let attachment = AgentAttachment {
            id: Uuid::now_v7(),
            name: "large.bin".into(),
            mime: "application/octet-stream".into(),
            size: 300 * 1024 * 1024,
            sha256: "a".repeat(64),
        };
        let first_attempt = Uuid::now_v7();
        manager
            .upload_start(pane, first_attempt, attachment.clone())
            .await
            .unwrap();
        let first_path = manager.staging.lock().await[&attachment.id].path.clone();
        manager
            .upload_start(pane, Uuid::now_v7(), attachment)
            .await
            .unwrap();
        assert!(!first_path.exists());
        manager.close(pane).await;
        assert!(manager.staging.lock().await.is_empty());
        fs::remove_dir_all(&manager.provider_state_dir)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn an_upload_is_kept_under_its_day_and_id_by_its_name_after_its_pane_closes() {
        let manager = test_manager().await;
        let pane = PaneId::new();
        manager
            .insert_runtime(pane, "claude".into(), "upload-test".into())
            .await;
        let bytes = b"%PDF-1.7 quarterly";
        let attachment = AgentAttachment {
            id: Uuid::now_v7(),
            name: "Q3: plan?.pdf".into(),
            mime: "application/pdf".into(),
            size: bytes.len() as u64,
            sha256: Sha256::digest(bytes)
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect(),
        };
        let attempt = Uuid::now_v7();
        manager
            .upload_start(pane, attempt, attachment.clone())
            .await
            .unwrap();
        let staged = manager.staging.lock().await[&attachment.id].path.clone();
        assert_eq!(staged.parent().unwrap(), manager.uploads_root.join(STAGING));
        manager
            .upload_chunk(pane, attempt, attachment.id, 0, BASE64.encode(&bytes[..4]))
            .await
            .unwrap();
        let mut changed = attachment.clone();
        changed.size += 1;
        assert!(manager.upload_start(pane, attempt, changed).await.is_err());
        let offset = manager
            .upload_start(pane, attempt, attachment.clone())
            .await
            .unwrap();
        assert_eq!(offset, 4);
        manager
            .upload_chunk(
                pane,
                attempt,
                attachment.id,
                offset,
                BASE64.encode(&bytes[4..]),
            )
            .await
            .unwrap();
        manager
            .upload_complete(pane, Uuid::now_v7(), Uuid::now_v7(), attempt, attachment.id)
            .await
            .unwrap();
        let (_, path) = db::load_agent_attachment(&manager.pool, pane, attachment.id)
            .await
            .unwrap()
            .unwrap();
        let day = jiff::Zoned::now().strftime("%Y-%m-%d").to_string();
        assert_eq!(
            path,
            manager
                .uploads_root
                .join(&day)
                .join(attachment.id.to_string())
                .join("Q3_ plan_.pdf")
        );
        assert_eq!(fs::read(&path).await.unwrap(), bytes);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&path), 0o600);
            for directory in path.ancestors().skip(1).take(3) {
                assert_eq!(mode(directory), 0o700, "{}", directory.display());
            }
        }

        // Closing the Pane leaves the user's file, and its record lets a restored Pane send it.
        manager.close(pane).await;
        assert!(path.is_file());
        assert!(
            db::load_agent_attachment(&manager.pool, pane, attachment.id)
                .await
                .unwrap()
                .is_some()
        );
        fs::remove_dir_all(&manager.provider_state_dir)
            .await
            .unwrap();
    }

    #[test]
    fn a_kept_name_is_the_users_name_made_valid_everywhere() {
        assert_eq!(stored_name("보고서 최종.xlsx"), "보고서 최종.xlsx");
        assert_eq!(
            stored_name("a/b\\c<d>e:f\"g|h?i*j\u{7}k.txt"),
            "a_b_c_d_e_f_g_h_i_j_k.txt"
        );
        assert_eq!(stored_name("notes. . "), "notes");
        assert_eq!(stored_name(".env"), ".env");
        assert_eq!(stored_name(".."), "upload");
        assert_eq!(stored_name(""), "upload");
        assert_eq!(stored_name("con"), "_con");
        assert_eq!(stored_name("NUL.tar.gz"), "_NUL.tar.gz");
        assert_eq!(stored_name("com1.txt"), "_com1.txt");
        assert_eq!(stored_name("LPT²"), "_LPT²");
        assert_eq!(stored_name("console.log"), "console.log");
        assert_eq!(stored_name("COM10"), "COM10");
        let long = format!("{}.pdf", "한".repeat(100));
        let kept = stored_name(&long);
        assert!(kept.len() <= STORED_NAME_BYTES && kept.len() > STORED_NAME_BYTES - 3);
        assert_eq!(kept, format!("{}.pdf", "한".repeat(48)));
        let unextended = "x".repeat(400);
        assert_eq!(stored_name(&unextended), "x".repeat(STORED_NAME_BYTES));
    }
}
