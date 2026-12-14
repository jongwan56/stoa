//! Scripted provider responses and events for Daemon and Agent Host fixtures.
use crate::error::{DaemonError, DaemonResult};
use serde_json::Value;
#[cfg(all(test, unix))]
use serde_json::json;
#[cfg(unix)]
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

struct Request {
    method: String,
    args: Value,
    response: oneshot::Sender<DaemonResult<(Value, u64)>>,
}

#[derive(Clone)]
pub(crate) struct ProviderFixture {
    requests: mpsc::Sender<Request>,
    #[cfg(unix)]
    events: Arc<std::sync::Mutex<Vec<mpsc::Sender<Value>>>>,
    #[cfg(unix)]
    alive: Arc<AtomicBool>,
}

impl ProviderFixture {
    #[cfg(any(test, all(unix, feature = "test-support")))]
    pub(crate) fn fixture_handler(handler: impl Fn(&str, Value) -> Value + Send + 'static) -> Self {
        Self::fixture_results(move |method, args| Ok(handler(method, args)))
    }

    /// A scripted runtime: `handler` answers each request, which may fail like the real one.
    #[cfg(any(test, all(unix, feature = "test-support")))]
    pub(crate) fn fixture_results(
        handler: impl Fn(&str, Value) -> DaemonResult<Value> + Send + 'static,
    ) -> Self {
        let (requests, mut incoming) = mpsc::channel::<Request>(16);
        tokio::spawn(async move {
            while let Some(request) = incoming.recv().await {
                let result = handler(&request.method, request.args);
                let _ = request.response.send(result.map(|value| (value, 0)));
            }
        });
        Self {
            requests,
            #[cfg(unix)]
            events: Arc::new(std::sync::Mutex::new(Vec::new())),
            #[cfg(unix)]
            alive: Arc::new(AtomicBool::new(true)),
        }
    }

    /// Publishes an event as the scripted runtime.
    #[cfg(all(test, unix))]
    pub(crate) async fn fixture_emit(&self, event: Value) {
        publish(&self.events, event).await;
    }

    /// Ends the scripted runtime as if its process exited.
    #[cfg(all(test, unix))]
    pub(crate) async fn fixture_exit(&self) {
        self.alive.store(false, Ordering::Release);
        publish(
            &self.events,
            json!({"disconnected": "Agent fixture closed"}),
        )
        .await;
    }

    /// Brings the scripted runtime back, standing in for the Host's next runtime.
    #[cfg(all(test, unix))]
    pub(crate) fn fixture_revive(&self) {
        self.alive.store(true, Ordering::Release);
    }

    #[cfg(unix)]
    pub(crate) fn subscribe(&self) -> mpsc::Receiver<Value> {
        let (sender, receiver) = mpsc::channel(2048);
        self.events
            .lock()
            .expect("fixture subscribers")
            .push(sender);
        receiver
    }

    pub(crate) async fn request(&self, method: &str, args: Value) -> DaemonResult<Value> {
        self.request_sequenced(method, args)
            .await
            .map(|(value, _)| value)
    }

    #[cfg(unix)]
    pub(crate) fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
    }

    pub(crate) async fn request_sequenced(
        &self,
        method: &str,
        args: Value,
    ) -> DaemonResult<(Value, u64)> {
        let (response, receiver) = oneshot::channel();
        self.requests
            .send(Request {
                method: method.into(),
                args,
                response,
            })
            .await
            .map_err(|_| DaemonError::remote("Agent fixture stopped"))?;
        tokio::time::timeout(REQUEST_TIMEOUT, receiver)
            .await
            .map_err(|_| DaemonError::remote(format!("Agent fixture did not answer {method}")))?
            .map_err(|_| DaemonError::remote("Agent fixture stopped"))?
    }
}

/// Every Host recorder receives every event in order. Backpressure reaches the
/// native pipe; a slow recorder cannot silently evict completion or input events.
#[cfg(all(test, unix))]
async fn publish(subscribers: &std::sync::Mutex<Vec<mpsc::Sender<Value>>>, event: Value) {
    let senders = {
        let mut subscribers = subscribers.lock().expect("fixture subscribers");
        subscribers.retain(|sender| !sender.is_closed());
        subscribers.clone()
    };
    for sender in senders {
        let _ = sender.send(event.clone()).await;
    }
}
