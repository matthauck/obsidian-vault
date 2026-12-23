//! Pure building blocks for vaultd: the wire protocol, path rules, the
//! per-file resolution rules, the safety guards and conflict-file naming.
//!
//! Nothing in this crate does I/O, so every rule here can be unit and
//! property tested on its own.

pub mod conflict;
pub mod guard;
pub mod paths;
pub mod protocol;
pub mod rules;

pub use protocol::PROTOCOL_VERSION;
