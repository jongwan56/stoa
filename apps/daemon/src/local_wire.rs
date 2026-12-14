use serde::{Serialize, de::DeserializeOwned};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::error::{DaemonError, DaemonResult};

#[derive(Default)]
pub struct FrameReader {
    header: [u8; 4],
    header_read: usize,
    payload: Vec<u8>,
    payload_read: usize,
}

impl FrameReader {
    pub async fn read<T: DeserializeOwned, R: AsyncRead + Unpin>(
        &mut self,
        reader: &mut R,
    ) -> DaemonResult<T> {
        while self.header_read < self.header.len() {
            let count = reader.read(&mut self.header[self.header_read..]).await?;
            if count == 0 {
                return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof).into());
            }
            self.header_read += count;
        }
        let length = u32::from_be_bytes(self.header) as usize;
        if length == 0 {
            return Err(DaemonError::configuration(
                "invalid local Host message length",
            ));
        }
        self.payload.resize(length, 0);
        while self.payload_read < length {
            let count = reader.read(&mut self.payload[self.payload_read..]).await?;
            if count == 0 {
                return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof).into());
            }
            self.payload_read += count;
        }
        let value = serde_json::from_slice(&self.payload)?;
        self.header_read = 0;
        self.payload_read = 0;
        self.payload.clear();
        Ok(value)
    }
}

pub async fn read<T: DeserializeOwned, R: AsyncRead + Unpin>(reader: &mut R) -> DaemonResult<T> {
    FrameReader::default().read(reader).await
}

pub async fn write<T: Serialize, W: AsyncWrite + Unpin>(
    writer: &mut W,
    value: &T,
) -> DaemonResult<()> {
    let payload = serde_json::to_vec(value)?;
    let length = u32::try_from(payload.len())
        .map_err(|_| DaemonError::configuration("local Host frame length cannot be represented"))?;
    writer.write_all(&length.to_be_bytes()).await?;
    writer.write_all(&payload).await?;
    writer.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn messages_above_the_former_sixteen_mib_limit_round_trip() {
        let (mut writer, mut reader) = tokio::io::duplex(4096);
        let value = "x".repeat(16 * 1024 * 1024 + 1);
        let expected = value.clone();
        let sending = tokio::spawn(async move { write(&mut writer, &value).await.unwrap() });
        assert_eq!(read::<String, _>(&mut reader).await.unwrap(), expected);
        sending.await.unwrap();
    }
}
