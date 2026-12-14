//! Route registration and bounded, non-replayable streams shared by runtime transports.

use std::{
    collections::HashMap,
    hash::Hash,
    io,
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use stoa_protocol::{TUNNEL_MAX_PAYLOAD, TunnelFrame, TunnelKind};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream},
    sync::{Mutex, OwnedSemaphorePermit, Semaphore, mpsc, oneshot},
};
use uuid::Uuid;

type Registered<T> = (Uuid, mpsc::Sender<T>);

/// A connection's background writer must not outlive the owning connection.
pub struct AbortTask<T>(pub tokio::task::JoinHandle<T>);
impl<T> Drop for AbortTask<T> {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Removal is registration-aware: cleanup from an old connection cannot remove its replacement.
pub struct Routes<K, T>(Mutex<HashMap<K, Registered<T>>>);

impl<K: Eq + Hash, T> Default for Routes<K, T> {
    fn default() -> Self {
        Self(Mutex::new(HashMap::new()))
    }
}

impl<K: Eq + Hash, T> Routes<K, T> {
    pub async fn register(&self, key: K, capacity: usize) -> (Uuid, mpsc::Receiver<T>) {
        let (id, _, rx) = self.register_with_sender(key, capacity).await;
        (id, rx)
    }

    pub async fn register_with_sender(
        &self,
        key: K,
        capacity: usize,
    ) -> (Uuid, mpsc::Sender<T>, mpsc::Receiver<T>) {
        let id = Uuid::now_v7();
        let (tx, rx) = mpsc::channel(capacity);
        self.0.lock().await.insert(key, (id, tx.clone()));
        (id, tx, rx)
    }
    pub async fn sender(&self, key: &K) -> Option<mpsc::Sender<T>> {
        self.0.lock().await.get(key).map(|entry| entry.1.clone())
    }
    pub async fn remove(&self, key: &K) {
        self.0.lock().await.remove(key);
    }
    pub async fn remove_if(&self, key: &K, id: Uuid) {
        let mut entries = self.0.lock().await;
        if entries.get(key).is_some_and(|entry| entry.0 == id) {
            entries.remove(key);
        }
    }
}

// Every stream has room for its own first burst even when another stream has borrowed
// all the extra capacity. Also bound the number of tiny frames independently of bytes.
const RESERVED_FRAMES: usize = 16;
const MAX_QUEUED_FRAMES: usize = 1024;
const SHARED_BURST_BYTES: usize = 64 * 1024 * 1024;
const WRITE_IDLE: Duration = Duration::from_secs(15);

struct QueuedFrame {
    frame: TunnelFrame,
    _burst: Option<OwnedSemaphorePermit>,
}

struct Inbound {
    frames: mpsc::Receiver<QueuedFrame>,
    cancelled: oneshot::Receiver<()>,
}

struct StreamRoute {
    sender: mpsc::Sender<QueuedFrame>,
    // Removing the route must also interrupt blocked socket writes.
    _cancel: oneshot::Sender<()>,
}

pub struct StreamMux {
    burst: Arc<Semaphore>,
    closed: AtomicBool,
    streams: Mutex<HashMap<Uuid, StreamRoute>>,
    outbound: mpsc::Sender<TunnelFrame>,
}

struct PendingOpen {
    mux: Weak<StreamMux>,
    id: Uuid,
    armed: bool,
}

impl Drop for PendingOpen {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Some(mux) = self.mux.upgrade() else {
            return;
        };
        let id = self.id;
        tokio::spawn(async move {
            mux.streams.lock().await.remove(&id);
            let _ = mux
                .outbound
                .send(TunnelFrame::new(TunnelKind::Close, id))
                .await;
        });
    }
}

impl StreamMux {
    pub fn new(outbound: mpsc::Sender<TunnelFrame>) -> Arc<Self> {
        Arc::new(Self {
            burst: Arc::new(Semaphore::new(SHARED_BURST_BYTES)),
            closed: AtomicBool::new(false),
            streams: Mutex::new(HashMap::new()),
            outbound,
        })
    }

    async fn register(&self, id: Uuid) -> io::Result<Inbound> {
        let mut streams = self.streams.lock().await;
        if self.closed.load(Ordering::Relaxed) {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        if streams.len() >= 64 || streams.contains_key(&id) {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let (tx, rx) = mpsc::channel(MAX_QUEUED_FRAMES);
        let (cancel, cancelled) = oneshot::channel();
        streams.insert(
            id,
            StreamRoute {
                sender: tx,
                _cancel: cancel,
            },
        );
        Ok(Inbound {
            frames: rx,
            cancelled,
        })
    }

    pub async fn open(self: &Arc<Self>, port: u16) -> io::Result<DuplexStream> {
        let id = Uuid::now_v7();
        let mut inbound = self.register(id).await?;
        let mut pending = PendingOpen {
            mux: Arc::downgrade(self),
            id,
            armed: true,
        };
        let mut frame = TunnelFrame::new(TunnelKind::Open, id);
        frame.port = port;
        let result: io::Result<()> = tokio::time::timeout(Duration::from_secs(10), async {
            self.outbound
                .send(frame)
                .await
                .map_err(|_| io::ErrorKind::BrokenPipe)?;
            match inbound.frames.recv().await.map(|queued| queued.frame) {
                Some(frame) if frame.kind == TunnelKind::Ready => Ok(()),
                _ => Err(io::ErrorKind::ConnectionRefused.into()),
            }
        })
        .await
        .unwrap_or_else(|_| Err(io::ErrorKind::TimedOut.into()));
        result?;
        let (client, transport) = tokio::io::duplex(TUNNEL_MAX_PAYLOAD);
        self.spawn_stream(id, transport, inbound);
        pending.armed = false;
        Ok(client)
    }

    /// Only the authorized Daemon-facing route may accept Open frames. Destinations are literal
    /// loopback addresses, never a client-supplied hostname, URL, redirect or proxy setting.
    pub async fn accept_loopback(self: &Arc<Self>, frame: TunnelFrame) {
        if frame.kind != TunnelKind::Open || frame.port == 0 {
            return;
        }
        let id = frame.stream_id;
        let Ok(inbound) = self.register(id).await else {
            let _ = self
                .outbound
                .try_send(TunnelFrame::new(TunnelKind::Close, id));
            return;
        };
        let this = Arc::clone(self);
        tokio::spawn(async move {
            let connected = tokio::time::timeout(Duration::from_secs(5), async {
                match tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, frame.port))
                    .await
                {
                    Ok(stream) => Ok(stream),
                    Err(_) => {
                        tokio::net::TcpStream::connect((std::net::Ipv6Addr::LOCALHOST, frame.port))
                            .await
                    }
                }
            })
            .await;
            if let Ok(Ok(stream)) = connected {
                if this.closed.load(Ordering::Relaxed) {
                    return;
                }
                if this
                    .outbound
                    .send(TunnelFrame::new(TunnelKind::Ready, id))
                    .await
                    .is_ok()
                {
                    this.spawn_stream(id, stream, inbound);
                    return;
                }
            }
            this.streams.lock().await.remove(&id);
            let _ = this
                .outbound
                .try_send(TunnelFrame::new(TunnelKind::Close, id));
        });
    }

    pub async fn receive(&self, frame: TunnelFrame) {
        let id = frame.stream_id;
        let mut streams = self.streams.lock().await;
        let Some(route) = streams.get(&id) else {
            return;
        };
        // Never wait for a client in the shared WebSocket reader. Keep frames in order
        // and charge excess bytes until the stream takes them or its queue is dropped.
        let queued = route.sender.max_capacity() - route.sender.capacity();
        let burst = if queued >= RESERVED_FRAMES && !frame.payload.is_empty() {
            let Ok(permit) = self
                .burst
                .clone()
                .try_acquire_many_owned(frame.payload.len() as u32)
            else {
                streams.remove(&id);
                return;
            };
            Some(permit)
        } else {
            None
        };
        if route
            .sender
            .try_send(QueuedFrame {
                frame,
                _burst: burst,
            })
            .is_err()
        {
            streams.remove(&id);
        }
    }

    pub async fn shutdown(&self) {
        self.closed.store(true, Ordering::Relaxed);
        self.streams.lock().await.clear();
    }

    fn spawn_stream<S>(self: &Arc<Self>, id: Uuid, stream: S, inbound: Inbound)
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let weak = Arc::downgrade(self);
        let outbound = self.outbound.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = inbound.cancelled => {}
                _ = tokio::time::timeout(Duration::from_secs(8 * 60 * 60),
                    pipe(id, stream, inbound.frames, &outbound)) => {
                    if let Some(this) = Weak::upgrade(&weak) {
                        this.streams.lock().await.remove(&id);
                    }
                }
            }
            let _ = outbound.try_send(TunnelFrame::new(TunnelKind::Close, id));
        });
    }
}

async fn pipe<S: AsyncRead + AsyncWrite + Unpin>(
    id: Uuid,
    stream: S,
    mut inbound: mpsc::Receiver<QueuedFrame>,
    outbound: &mpsc::Sender<TunnelFrame>,
) -> io::Result<()> {
    let (mut reader, mut writer) = tokio::io::split(stream);
    let mut buffer = vec![0; TUNNEL_MAX_PAYLOAD];
    let mut read_eof = false;
    let mut write_eof = false;
    loop {
        if read_eof && write_eof {
            return Ok(());
        }
        tokio::select! {
            read = reader.read(&mut buffer), if !read_eof => {
                let size = read?;
                let mut frame = TunnelFrame::new(if size == 0 { TunnelKind::Eof } else { TunnelKind::Data }, id);
                frame.payload.extend_from_slice(&buffer[..size]);
                outbound.send(frame).await.map_err(|_| io::ErrorKind::BrokenPipe)?;
                read_eof = size == 0;
            }
            queued = inbound.recv() => match queued.map(|queued| queued.frame) {
                Some(frame) if frame.kind == TunnelKind::Data && !write_eof => {
                    let mut bytes = frame.payload.as_slice();
                    while !bytes.is_empty() {
                        let n = tokio::time::timeout(WRITE_IDLE, writer.write(bytes)).await
                            .map_err(|_| io::ErrorKind::TimedOut)??;
                        if n == 0 { return Err(io::ErrorKind::WriteZero.into()); }
                        bytes = &bytes[n..];
                    }
                }
                Some(frame) if frame.kind == TunnelKind::Eof && !write_eof => { writer.shutdown().await?; write_eof = true; }
                _ => return Ok(()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn stale_cleanup_keeps_replacement_route() {
        let routes = Routes::<u8, u8>::default();
        let (old, _) = routes.register(1, 1).await;
        let (new, mut rx) = routes.register(1, 1).await;
        routes.remove_if(&1, old).await;
        routes.sender(&1).await.unwrap().send(7).await.unwrap();
        assert_eq!(rx.recv().await, Some(7));
        routes.remove_if(&1, new).await;
        assert!(routes.sender(&1).await.is_none());
    }
    #[tokio::test]
    async fn a_slow_reader_gets_every_byte_while_another_stream_opens() {
        let (tx, _outbound) = mpsc::channel(16);
        let mux = StreamMux::new(tx);
        let slow = Uuid::now_v7();
        let healthy = Uuid::now_v7();
        let mut other = mux.register(healthy).await.unwrap();
        let (mut client, writer) = tokio::io::duplex(TUNNEL_MAX_PAYLOAD);
        mux.spawn_stream(slow, writer, mux.register(slow).await.unwrap());
        let mut chunk = vec![0; TUNNEL_MAX_PAYLOAD];
        tokio::time::timeout(Duration::from_secs(5), async {
            // The other stream must get its frame before the slow client starts draining.
            for i in 0..48 {
                let mut data = TunnelFrame::new(TunnelKind::Data, slow);
                data.payload = vec![i; TUNNEL_MAX_PAYLOAD];
                mux.receive(data).await;
            }
            mux.receive(TunnelFrame::new(TunnelKind::Eof, slow)).await;
            mux.receive(TunnelFrame::new(TunnelKind::Ready, healthy))
                .await;
            assert_eq!(
                other.frames.recv().await.unwrap().frame.kind,
                TunnelKind::Ready
            );
            for i in 0..48 {
                if i % 8 == 0 {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
                client.read_exact(&mut chunk).await.unwrap();
                assert!(chunk.iter().all(|byte| *byte == i));
            }
            assert_eq!(client.read(&mut chunk).await.unwrap(), 0);
            assert_eq!(mux.burst.available_permits(), SHARED_BURST_BYTES);
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn exhausting_the_burst_budget_preserves_each_streams_reserved_frames() {
        let (tx, _rx) = mpsc::channel(1);
        let mux = StreamMux::new(tx);
        let _held = mux
            .burst
            .clone()
            .try_acquire_many_owned((SHARED_BURST_BYTES - 1) as u32)
            .unwrap();
        let slow = Uuid::now_v7();
        let healthy = Uuid::now_v7();
        let blocked = mux.register(slow).await.unwrap();
        let mut other = mux.register(healthy).await.unwrap();
        let data = |id| {
            let mut frame = TunnelFrame::new(TunnelKind::Data, id);
            frame.payload = vec![1];
            frame
        };
        for _ in 0..=RESERVED_FRAMES {
            mux.receive(data(slow)).await;
        }
        assert_eq!(mux.burst.available_permits(), 0);
        for _ in 0..RESERVED_FRAMES {
            mux.receive(data(healthy)).await;
        }
        mux.receive(data(slow)).await;
        assert!(blocked.frames.is_closed());
        assert!(!other.frames.is_closed());
        assert_eq!(other.frames.recv().await.unwrap().frame, data(healthy));
        drop(blocked);
        assert_eq!(mux.burst.available_permits(), 1);
    }

    #[tokio::test]
    async fn a_stalled_writer_only_closes_its_own_tunnel() {
        let (tx, mut outbound) = mpsc::channel(16);
        let mux = StreamMux::new(tx);
        let slow = Uuid::now_v7();
        let healthy = Uuid::now_v7();
        let mut other = mux.register(healthy).await.unwrap();
        let (mut client, writer) = tokio::io::duplex(1);
        mux.spawn_stream(slow, writer, mux.register(slow).await.unwrap());
        tokio::time::timeout(Duration::from_secs(3), async {
            for _ in 0..MAX_QUEUED_FRAMES + 2 {
                let mut frame = TunnelFrame::new(TunnelKind::Data, slow);
                frame.payload = vec![1, 2];
                mux.receive(frame).await;
            }
            mux.receive(TunnelFrame::new(TunnelKind::Ready, healthy))
                .await;
            assert_eq!(
                other.frames.recv().await.unwrap().frame.kind,
                TunnelKind::Ready
            );
            let close = outbound.recv().await.unwrap();
            assert_eq!((close.stream_id, close.kind), (slow, TunnelKind::Close));
            client.read_to_end(&mut Vec::new()).await.unwrap();
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn tunnel_transfers_bytes_half_closes_and_disconnects() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            socket.read_to_end(&mut bytes).await.unwrap();
            assert_eq!(&bytes, b"request");
            socket.write_all(b"response").await.unwrap();
        });
        let (a_tx, mut a_rx) = mpsc::channel(32);
        let (b_tx, mut b_rx) = mpsc::channel(32);
        let a = StreamMux::new(a_tx);
        let b = StreamMux::new(b_tx);
        let a2 = a.clone();
        let b2 = b.clone();
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    Some(frame) = a_rx.recv() => if frame.kind == TunnelKind::Open { b2.accept_loopback(frame).await; } else { b2.receive(frame).await; },
                    Some(frame) = b_rx.recv() => a2.receive(frame).await,
                    else => break,
                }
            }
        });
        let mut client = a.open(port).await.unwrap();
        client.write_all(b"request").await.unwrap();
        client.shutdown().await.unwrap();
        let mut result = Vec::new();
        tokio::time::timeout(Duration::from_secs(3), client.read_to_end(&mut result))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&result, b"response");
        a.shutdown().await;
        b.shutdown().await;
        task.abort();
    }
}
