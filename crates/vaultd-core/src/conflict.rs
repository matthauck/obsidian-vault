//! Conflict file names: `Folder/Note (conflict iPhone 2026-12-23 1410).md`.

/// Keep device names safe for file names.
pub fn sanitize_device(device: &str) -> String {
    let s: String = crate::paths::canonical(device)
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' || c == ' ' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let s = s.trim().to_string();
    if s.is_empty() {
        "device".into()
    } else {
        s
    }
}

/// Name for the device's copy of a conflicting file. `stamp` is a local
/// time like `2026-12-23 1410`. `taken` says whether a path already exists.
pub fn conflict_path(
    path: &str,
    device: &str,
    stamp: &str,
    taken: impl Fn(&str) -> bool,
) -> String {
    let (dir, name) = match path.rsplit_once('/') {
        Some((d, n)) => (Some(d), n),
        None => (None, path),
    };
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s, Some(e)),
        _ => (name, None),
    };
    let device = sanitize_device(device);
    let build = |n: usize| {
        // Shorten the name so that the whole fits what a disk allows.
        let fit = |stem: &str, rest: usize| {
            let mut end = stem.len().min(crate::paths::MAX_NAME.saturating_sub(rest));
            while !stem.is_char_boundary(end) {
                end -= 1;
            }
            stem[..end].trim_end().to_string()
        };
        let suffix = if n == 1 {
            String::new()
        } else {
            format!(" {n}")
        };
        let mut tail = format!(" (conflict {device} {stamp}{suffix})");
        if let Some(e) = ext {
            tail = format!("{tail}.{e}");
        }
        let file = format!("{}{tail}", fit(stem, tail.len()));
        match dir {
            Some(d) => format!("{d}/{file}"),
            None => file,
        }
    };
    let mut n = 1;
    loop {
        let candidate = build(n);
        if !taken(&candidate) {
            return candidate;
        }
        n += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn names() {
        let none = |_: &str| false;
        assert_eq!(
            conflict_path("Daily/2026-12-23.md", "iPhone", "2026-12-23 1410", none),
            "Daily/2026-12-23 (conflict iPhone 2026-12-23 1410).md"
        );
        assert_eq!(
            conflict_path("README", "Mac/1", "t", none),
            "README (conflict Mac-1 t)"
        );
        assert_eq!(
            conflict_path(".hidden", "d", "t", none),
            ".hidden (conflict d t)"
        );
        for stem in ["x".repeat(250), "é".repeat(125)] {
            let c = conflict_path(&format!("d/{stem}.png"), "iPhone", "2026-12-23 1410", none);
            assert!(crate::paths::validate(&c).is_ok(), "{c}");
            assert!(c.ends_with(" (conflict iPhone 2026-12-23 1410).png"));
        }
        let taken = |p: &str| p == "a (conflict d t).md";
        assert_eq!(
            conflict_path("a.md", "d", "t", taken),
            "a (conflict d t 2).md"
        );
    }

    proptest! {
        #[test]
        fn conflict_path_is_valid_and_distinct(path in "[a-zA-Z0-9 ]{1,8}(/[a-zA-Z0-9 ]{1,8}){0,2}(\\.[a-z]{1,4})?", dev in ".{0,12}") {
            let p = path.trim();
            prop_assume!(crate::paths::validate(p).is_ok() && !p.split('/').any(|s| s.trim() != s || s.is_empty()));
            let c = conflict_path(p, &dev, "2026-12-23 1410", |_| false);
            prop_assert!(crate::paths::validate(&c).is_ok());
            prop_assert_ne!(&c, p);
            prop_assert_eq!(crate::paths::extension(&c), crate::paths::extension(p));
        }
    }
}
