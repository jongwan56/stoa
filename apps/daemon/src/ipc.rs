use std::{path::Path, sync::Arc};

use stoa_domain::DaemonId;
use stoa_protocol::{TERMINAL_HEADER_LEN, TERMINAL_MAX_PAYLOAD, TerminalFrame, TerminalFrameKind};
use stoa_transport::AbortTask;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::{
    error::{DaemonError, DaemonResult},
    terminal::{TerminalManager, TerminalRouteTarget},
};

const MAX_FRAME_SIZE: usize = TERMINAL_HEADER_LEN + TERMINAL_MAX_PAYLOAD;

#[cfg(unix)]
pub async fn start(
    state_dir: &Path,
    _daemon_id: DaemonId,
    terminals: Arc<TerminalManager>,
) -> DaemonResult<AbortTask<()>> {
    use std::os::unix::fs::PermissionsExt;

    let path = state_dir.join("terminal.sock");
    match tokio::fs::remove_file(&path).await {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let listener = tokio::net::UnixListener::bind(&path)?;
    tokio::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).await?;
    Ok(AbortTask(tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let terminals = Arc::clone(&terminals);
            tokio::spawn(async move {
                let _ = serve_stream(stream, terminals).await;
            });
        }
    })))
}

#[cfg(windows)]
pub async fn start(
    _state_dir: &Path,
    daemon_id: DaemonId,
    terminals: Arc<TerminalManager>,
) -> DaemonResult<AbortTask<()>> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let pipe_name = format!(r"\\.\pipe\stoa-terminal-{daemon_id}");
    Ok(AbortTask(tokio::spawn(async move {
        loop {
            let Ok(server) = ServerOptions::new()
                .first_pipe_instance(false)
                .reject_remote_clients(true)
                .create(&pipe_name)
            else {
                break;
            };
            if server.connect().await.is_err() {
                break;
            }
            let terminals = Arc::clone(&terminals);
            tokio::spawn(async move {
                let _ = serve_stream(server, terminals).await;
            });
        }
    })))
}

async fn serve_stream<S>(mut stream: S, terminals: Arc<TerminalManager>) -> DaemonResult<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let first = read_frame(&mut stream).await?;
    if first.kind != TerminalFrameKind::Attach || first.attachment_id.is_nil() {
        return Err(DaemonError::configuration(
            "IPC must begin with an attach frame",
        ));
    }
    let pane_id = first.pane_id;
    let attachment_id = first.attachment_id;
    let (route_id, mut outbound) = terminals.register_wire_route(TerminalRouteTarget::Attachment {
        pane_id,
        attachment_id,
    });
    terminals.handle_wire(route_id, first).await?;
    loop {
        tokio::select! {
            inbound = read_frame(&mut stream) => match inbound {
                Ok(frame) if frame.pane_id == pane_id
                    && frame.attachment_id == attachment_id
                    && matches!(frame.kind, TerminalFrameKind::Input
                        | TerminalFrameKind::ResizeClaim
                        | TerminalFrameKind::ResizeUpdate) => terminals.handle_wire(route_id, frame).await?,
                _ => break,
            },
            outbound = outbound.recv() => match outbound {
                Some(frame) => write_frame(&mut stream, &frame).await?,
                None => break,
            }
        }
    }
    terminals.unregister_route(route_id);
    Ok(())
}

async fn read_frame<S: AsyncRead + Unpin>(stream: &mut S) -> DaemonResult<TerminalFrame> {
    let length = stream.read_u32().await? as usize;
    if !(TERMINAL_HEADER_LEN..=MAX_FRAME_SIZE).contains(&length) {
        return Err(DaemonError::configuration(
            "invalid IPC terminal frame length",
        ));
    }
    let mut bytes = vec![0; length];
    stream.read_exact(&mut bytes).await?;
    TerminalFrame::decode(&bytes)
        .map_err(|error| DaemonError::configuration(format!("IPC terminal frame: {error}")))
}

async fn write_frame<S: AsyncWrite + Unpin>(
    stream: &mut S,
    frame: &TerminalFrame,
) -> DaemonResult<()> {
    let bytes = frame
        .encode()
        .map_err(|error| DaemonError::configuration(format!("IPC terminal frame: {error}")))?;
    stream.write_u32(bytes.len() as u32).await?;
    stream.write_all(&bytes).await?;
    stream.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use stoa_domain::PaneId;
    use uuid::Uuid;

    #[tokio::test]
    async fn ipc_length_prefix_preserves_binary_frame_boundaries() {
        let pane_id = PaneId::new();
        let mut frame = TerminalFrame::new(TerminalFrameKind::Input, pane_id);
        frame.attachment_id = Uuid::now_v7();
        frame.payload = b"hello\0terminal".to_vec();
        let (mut writer, mut reader) = tokio::io::duplex(MAX_FRAME_SIZE * 2);
        let expected = frame.clone();
        let write = tokio::spawn(async move { write_frame(&mut writer, &frame).await });
        assert_eq!(read_frame(&mut reader).await.unwrap(), expected);
        write.await.unwrap().unwrap();
    }
}
