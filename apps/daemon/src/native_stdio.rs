//! Bounded JSON lines for the coding agents that speak on stdin and stdout.
#[cfg(test)]
use crate::error::DaemonError;
use crate::error::DaemonResult;
use serde_json::Value;
use std::{io, process::Stdio};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    process::{Child, ChildStderr, ChildStdin, ChildStdout, Command},
};

const FRAMING_LIMIT: usize = 32 * 1024 * 1024;

pub(crate) struct Frames<R> {
    input: R,
    partial: Vec<u8>,
    limit: usize,
    skipping: bool,
}

pub(crate) enum Frame {
    Json(Value),
    Oversized(String),
    Invalid(serde_json::Error),
}

impl<R: AsyncBufRead + Unpin> Frames<R> {
    pub(crate) fn new(input: R) -> Self {
        Self {
            input,
            partial: Vec::new(),
            limit: FRAMING_LIMIT,
            skipping: false,
        }
    }

    pub(crate) fn with_limit(mut self, limit: usize) -> Self {
        self.limit = limit;
        self
    }

    /// Keep an unfinished line across cancellation while waiting for input or shutdown.
    #[cfg(test)]
    pub(crate) async fn next(&mut self) -> DaemonResult<Option<Value>> {
        match self.next_frame().await? {
            None => Ok(None),
            Some(Frame::Json(value)) => Ok(Some(value)),
            Some(Frame::Oversized(_)) => Err(DaemonError::ResponseTooLarge),
            Some(Frame::Invalid(error)) => Err(error.into()),
        }
    }

    pub(crate) async fn next_frame(&mut self) -> io::Result<Option<Frame>> {
        while self.skipping {
            let available = self.input.fill_buf().await?;
            let end = available.iter().position(|byte| *byte == b'\n');
            let consumed = end.map_or(available.len(), |index| index + 1);
            self.skipping = consumed > 0 && end.is_none();
            self.input.consume(consumed);
        }
        let remaining = self.limit.saturating_sub(self.partial.len()) + 1;
        (&mut self.input)
            .take(remaining as u64)
            .read_until(b'\n', &mut self.partial)
            .await?;
        if self.partial.is_empty() {
            return Ok(None);
        }
        if self.partial.len() > self.limit {
            self.skipping = self.partial.last() != Some(&b'\n');
            let head =
                String::from_utf8_lossy(&self.partial[..self.partial.len().min(192)]).into_owned();
            self.partial = Vec::new();
            return Ok(Some(Frame::Oversized(head)));
        }
        let line = serde_json::from_slice(&self.partial);
        self.partial.clear();
        Ok(Some(match line {
            Ok(value) => Frame::Json(value),
            Err(error) => Frame::Invalid(error),
        }))
    }
}

pub(crate) async fn write(
    output: &mut (impl AsyncWrite + Unpin),
    value: &Value,
) -> DaemonResult<()> {
    let mut frame = serde_json::to_vec(value)?;
    frame.push(b'\n');
    output.write_all(&frame).await?;
    Ok(())
}

pub(crate) type ChildOutput = Frames<BufReader<ChildStdout>>;

pub(crate) fn spawn(
    mut command: Command,
    capture_errors: bool,
) -> io::Result<(Child, ChildStdin, ChildOutput, Option<ChildStderr>)> {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(if capture_errors {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .kill_on_drop(true);
    let mut child = command.spawn()?;
    let input = child.stdin.take().expect("piped stdin");
    let output = Frames::new(BufReader::new(child.stdout.take().expect("piped stdout")));
    let errors = child.stderr.take();
    Ok((child, input, output, errors))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn cancelling_a_read_does_not_lose_a_partial_frame() {
        let (read, mut write) = tokio::io::duplex(64);
        let mut frames = Frames::new(BufReader::new(read));
        write.write_all(b"{\"value\":").await.unwrap();
        {
            let pending = frames.next();
            tokio::pin!(pending);
            assert!(futures_util::poll!(&mut pending).is_pending());
        }
        write.write_all(b"7}\n").await.unwrap();
        drop(write);
        assert_eq!(frames.next().await.unwrap(), Some(json!({"value":7})));
        assert_eq!(frames.next().await.unwrap(), None);
    }

    #[tokio::test]
    async fn reports_an_oversized_response_and_reads_the_next_frame() {
        let (read, mut write) = tokio::io::duplex(128);
        let mut frames = Frames::new(BufReader::new(read)).with_limit(21);
        write
            .write_all(b"{\"id\":4,\"result\":\"012345678901234567890\"}\n{\"id\":5}\n")
            .await
            .unwrap();
        assert!(
            matches!(frames.next_frame().await.unwrap(), Some(Frame::Oversized(head)) if head.starts_with("{\"id\":4,\"result\":"))
        );
        assert_eq!(frames.next().await.unwrap(), Some(json!({"id":5})));
    }
}
