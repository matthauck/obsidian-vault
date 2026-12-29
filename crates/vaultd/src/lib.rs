//! vaultd: keeps an Obsidian vault in git and syncs it with the vaultsync
//! Obsidian plugin. The binary is in main.rs; vaultctl reuses this library.

pub mod dates;
pub mod git;
pub mod mirror;
pub mod server;
pub mod store;
pub mod vault;

pub use vault::{Vault, VaultError};
