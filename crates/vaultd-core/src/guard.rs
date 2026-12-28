//! Safety guards. A push that trips one is not applied to `main`; it is
//! committed to a quarantine ref for review and the device is stopped.

#[derive(Debug, Clone, PartialEq)]
pub struct GuardConfig {
    /// More deletes than this in one push trips the guard.
    pub max_deletes: usize,
    /// ...as does deleting more than this fraction of the vault...
    pub max_delete_fraction: f64,
    /// ...but the fraction rule only applies from this many deletes up, so a
    /// tiny vault can still delete a few files.
    pub fraction_min_deletes: usize,
    /// Emptying more notes than this in one push trips the guard. Clearing a
    /// note or two is an ordinary edit (and stays in history).
    pub max_emptied: usize,
}

impl Default for GuardConfig {
    fn default() -> Self {
        Self {
            max_deletes: 20,
            max_delete_fraction: 0.05,
            fraction_min_deletes: 5,
            max_emptied: 2,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Trip {
    MassDelete { deletes: usize, total: usize },
    Truncation { paths: Vec<String> },
}

impl std::fmt::Display for Trip {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Trip::MassDelete { deletes, total } => {
                write!(f, "push would delete {deletes} of {total} files")
            }
            Trip::Truncation { paths } => {
                write!(
                    f,
                    "push would empty notes that had content: {}",
                    paths.join(", ")
                )
            }
        }
    }
}

/// `total`: files on the server before the push. `deletes`: files the push
/// would remove. `truncated`: notes the push would empty.
pub fn check(
    cfg: &GuardConfig,
    total: usize,
    deletes: usize,
    truncated: Vec<String>,
) -> Option<Trip> {
    let over_count = deletes > cfg.max_deletes;
    let over_fraction = deletes >= cfg.fraction_min_deletes
        && total > 0
        && (deletes as f64) > cfg.max_delete_fraction * total as f64;
    if over_count || over_fraction {
        return Some(Trip::MassDelete { deletes, total });
    }
    if truncated.len() > cfg.max_emptied {
        return Some(Trip::Truncation { paths: truncated });
    }
    None
}

/// True when content is only whitespace.
pub fn is_blank(bytes: &[u8]) -> bool {
    bytes.iter().all(|b| b.is_ascii_whitespace())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thresholds() {
        let c = GuardConfig::default();
        assert_eq!(check(&c, 1000, 20, vec![]), None);
        assert!(check(&c, 1000, 21, vec![]).is_some());
        // small vault: 4 deletes is fine even though it's 40%
        assert_eq!(check(&c, 10, 4, vec![]), None);
        // 5% rule from 5 deletes up
        assert!(check(&c, 60, 5, vec![]).is_some());
        assert_eq!(check(&c, 200, 5, vec![]), None);
        let notes = |n: usize| vec!["a.md".to_string(); n];
        assert_eq!(check(&c, 10, 0, notes(2)), None);
        assert!(check(&c, 10, 0, notes(3)).is_some());
    }

    #[test]
    fn blank() {
        assert!(is_blank(b""));
        assert!(is_blank(b" \n\t"));
        assert!(!is_blank(b" x "));
    }
}
