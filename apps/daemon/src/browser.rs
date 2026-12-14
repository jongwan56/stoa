use crate::{
    config::DaemonConfig,
    error::{DaemonError, DaemonResult},
};
use futures_util::StreamExt;
use std::{sync::Arc, time::Duration};
use stoa_protocol::{TUNNEL_HEADER_LEN, TUNNEL_MAX_PAYLOAD, TunnelFrame, TunnelKind};
use stoa_transport::{AbortTask, StreamMux};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};

/// Browser reconnects independently: a failed preview must not interrupt a running terminal.
/// Like the other relays it tries again at once when the control connection reaches the Server.
pub async fn run(
    config: DaemonConfig,
    credential: String,
    runtime_id: uuid::Uuid,
    mut reached: tokio::sync::watch::Receiver<u64>,
) {
    let mut delay = 1;
    loop {
        let started = tokio::time::Instant::now();
        if let Err(error) = connect(&config, &credential, runtime_id).await {
            tracing::debug!(%error, "browser relay disconnected");
        }
        if started.elapsed() >= Duration::from_secs(30) {
            delay = 1;
        }
        tokio::select! {
            () = tokio::time::sleep(Duration::from_secs(delay)) => delay = (delay * 2).min(15),
            changed = reached.changed() => {
                if changed.is_err() {
                    return;
                }
                delay = 1;
            }
        }
    }
}

struct Shutdown(Arc<StreamMux>);
impl Drop for Shutdown {
    fn drop(&mut self) {
        let mux = self.0.clone();
        tokio::spawn(async move {
            mux.shutdown().await;
        });
    }
}

async fn connect(
    config: &DaemonConfig,
    credential: &str,
    runtime_id: uuid::Uuid,
) -> DaemonResult<()> {
    let mut url = config
        .server_url
        .join(&format!("ws/daemon/{}/browser", config.daemon_id))?;
    let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    url.set_scheme(scheme)
        .map_err(|_| DaemonError::configuration("invalid browser relay URL"))?;
    url.query_pairs_mut()
        .append_pair("runtimeId", &runtime_id.to_string());
    let mut request = url.as_str().into_client_request()?;
    request.headers_mut().insert(
        "authorization",
        format!("Bearer {credential}")
            .parse()
            .map_err(|_| DaemonError::configuration("invalid browser credential"))?,
    );
    let ws_config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(TUNNEL_HEADER_LEN + TUNNEL_MAX_PAYLOAD))
        .max_frame_size(Some(TUNNEL_HEADER_LEN + TUNNEL_MAX_PAYLOAD));
    let (socket, _) = tokio::time::timeout(
        Duration::from_secs(10),
        tokio_tungstenite::connect_async_with_config(request, Some(ws_config), false),
    )
    .await
    .map_err(|_| DaemonError::configuration("browser connect timed out"))??;
    let (mut sink, mut incoming) = socket.split();
    let (outbound, mut frames) = mpsc::channel::<TunnelFrame>(32);
    let mux = StreamMux::new(outbound);
    let _shutdown = Shutdown(mux.clone());
    let (control, mut control_rx) = mpsc::channel::<Message>(8);
    let mut writer = AbortTask(tokio::spawn(async move {
        loop {
            tokio::select! {
                frame = frames.recv() => match frame {
                    Some(frame) => crate::relay::write(&mut sink,Message::Binary(frame.encode().map_err(DaemonError::configuration)?.into())).await?,
                    None => return Ok::<(), DaemonError>(()),
                },
                message = control_rx.recv() => match message { Some(message) => crate::relay::write(&mut sink,message).await?, None => return Ok(()) },
            }
        }
    }));
    let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_received = tokio::time::Instant::now();
    loop {
        tokio::select! {
            _=heartbeat.tick()=>{
                if last_received.elapsed()>Duration::from_secs(45) {return Err(DaemonError::configuration("browser heartbeat timed out"));}
                control.try_send(Message::Ping(Vec::new().into())).map_err(|_|DaemonError::configuration("browser writer full"))?;
            },
            message = incoming.next() => {last_received=tokio::time::Instant::now();match message {
                Some(Ok(Message::Binary(bytes))) => {
                    let frame = TunnelFrame::decode(&bytes).map_err(DaemonError::configuration)?;
                    if frame.kind == TunnelKind::Open { mux.accept_loopback(frame).await; }
                    else { mux.receive(frame).await; }
                }
                Some(Ok(Message::Ping(bytes))) => { if control.try_send(Message::Pong(bytes)).is_err() { return Ok(()); } },
                Some(Ok(Message::Pong(_))) => {},
                _ => return Ok(()),
            }
            },
            _ = &mut writer.0 => return Ok(()),
        }
    }
}
