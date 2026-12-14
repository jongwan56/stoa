//! Host file downloads: the Server asks the Daemon for one byte stream per HTTP request, and the
//! Daemon answers on its own socket so a large file never shares the Pane relay.
use serde::{Deserialize, Serialize};

/// Largest binary message on a download socket.
pub const FILE_DOWNLOAD_CHUNK_BYTES: usize = 256 * 1024;

/// One HTTP byte range as requested: `bytes=start-end`, `bytes=start-` or the suffix `bytes=-end`.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ByteRange {
    /// Absent for a suffix range, whose `end` is then the number of final bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end: Option<u64>,
}

impl ByteRange {
    /// Parses a single-range `Range` header. Multiple ranges and other units are ignored, which
    /// HTTP allows: the whole file is then served.
    pub fn parse(header: &str) -> Option<Self> {
        let spec = header.trim().strip_prefix("bytes=")?.trim();
        if spec.contains(',') {
            return None;
        }
        let (start, end) = spec.split_once('-')?;
        let number = |value: &str| -> Result<Option<u64>, ()> {
            let value = value.trim();
            if value.is_empty() {
                Ok(None)
            } else {
                value.parse().map(Some).map_err(|_| ())
            }
        };
        let (start, end) = (number(start).ok()?, number(end).ok()?);
        match (start, end) {
            (None, None) => None,
            (Some(start), Some(end)) if end < start => None,
            _ => Some(Self { start, end }),
        }
    }

    /// The inclusive bytes this range selects in a file of `size` bytes, or `None` when it
    /// selects nothing (HTTP 416).
    pub fn resolve(self, size: u64) -> Option<(u64, u64)> {
        let last = size.checked_sub(1)?;
        match (self.start, self.end) {
            (Some(start), _) if start > last => None,
            (Some(start), end) => Some((start, end.map_or(last, |end| end.min(last)))),
            (None, Some(0)) => None,
            (None, Some(suffix)) => Some((size.saturating_sub(suffix), last)),
            (None, None) => Some((0, last)),
        }
    }
}

/// The first message on a download socket: what the Server answers the HTTP request with.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum FileDownloadHeader {
    /// Bytes `start..=end` of the file follow; an empty file has `end` below `start`.
    Ready {
        file_name: String,
        mime_type: String,
        size: u64,
        start: u64,
        end: u64,
        partial: bool,
        etag: String,
    },
    ReadySealed {
        size: u64,
        start: u64,
        end: u64,
        partial: bool,
    },
    RangeNotSatisfiable {
        size: u64,
    },
    /// No session with this ID, or it expired.
    NotFound,
    /// The file changed or disappeared after the download started.
    Changed,
    /// Too many downloads are streaming from this Host.
    Busy,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_follow_http_semantics() {
        let parse = |value| ByteRange::parse(value);
        assert_eq!(parse("bytes=0-99").unwrap().resolve(1000), Some((0, 99)));
        assert_eq!(parse("bytes=900-").unwrap().resolve(1000), Some((900, 999)));
        assert_eq!(parse("bytes=-100").unwrap().resolve(1000), Some((900, 999)));
        assert_eq!(parse("bytes=-5000").unwrap().resolve(1000), Some((0, 999)));
        assert_eq!(
            parse("bytes=990-5000").unwrap().resolve(1000),
            Some((990, 999))
        );
        assert_eq!(parse(" bytes = 5-9").map(|r| r.resolve(10)), None);
        assert_eq!(parse("bytes=1000-").unwrap().resolve(1000), None);
        assert_eq!(parse("bytes=-0").unwrap().resolve(1000), None);
        assert_eq!(parse("bytes=0-").unwrap().resolve(0), None);
        assert_eq!(parse("bytes=0-1,4-5"), None);
        assert_eq!(parse("bytes=9-1"), None);
        assert_eq!(parse("bytes=-"), None);
        assert_eq!(parse("items=0-1"), None);
        assert_eq!(parse("bytes=a-1"), None);
    }
}
