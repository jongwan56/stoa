//! Tests of the Server as a whole, through its router and sockets, and the harness every Server
//! test shares.
mod client_sync;
mod device_api;
mod device_messages;
mod devices;
pub(crate) mod harness;
mod host_requests;
mod install;
mod otlp_relay;
mod persons;
mod protocol_guard;
mod relays;
mod shares;
mod web_assets;
