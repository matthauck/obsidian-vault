//! Rules for vault paths: what is valid, what the server manages itself, and
//! which files go to git-lfs.

/// Files the server writes itself; never synced to devices.
pub const SERVER_MANAGED: &[&str] = &[".gitattributes"];

/// Extensions stored in git-lfs (compared case-insensitively).
pub const DEFAULT_LFS_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tif", "tiff", "bmp", "pdf", "mp3", "m4a",
    "wav", "ogg", "flac", "mp4", "mov", "webm", "zip", "gz", "7z", "aac", "ai", "aiff", "avi",
    "avif", "bz2", "dmg", "doc", "docx", "epub", "ico", "jxl", "key", "m4v", "mkv", "mobi", "mpg",
    "numbers", "odt", "opus", "otf", "pages", "ppt", "pptx", "psd", "rar", "sqlite", "tar", "tgz",
    "ttf", "wma", "woff", "woff2", "xls", "xlsx", "xz",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathError(pub String);

impl std::fmt::Display for PathError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for PathError {}

/// The one spelling of a path the server stores: composed accents (NFC) and
/// plain spaces. Obsidian shows every file under this name whatever the disk
/// says (macOS puts a narrow no-break space in screenshot names), so two
/// spellings on the server would be one file on a device.
pub fn canonical(path: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    path.nfc()
        .map(|c| match c {
            '\u{a0}' | '\u{202f}' => ' ',
            c => c,
        })
        .collect()
}

/// Paths that fold to the same text are one file on Macs, iPhones and
/// Windows, whose disks ignore case.
pub fn fold(path: &str) -> String {
    canonical(path).to_lowercase()
}

/// Longest file or folder name, in bytes, that every device can store.
pub const MAX_NAME: usize = 255;

/// A vault path: relative, `/`-separated, no empty, `.` or `..` parts, and
/// nothing inside a `.git` folder.
pub fn validate(path: &str) -> Result<(), PathError> {
    let bad = |why: &str| Err(PathError(format!("invalid path {path:?}: {why}")));
    if path.is_empty() {
        return bad("empty");
    }
    if path.len() > 1024 {
        return bad("too long");
    }
    if path.starts_with('/') || path.ends_with('/') {
        return bad("leading or trailing slash");
    }
    if path
        .chars()
        .any(|c| c == '\\' || c == '\0' || c == '\n' || c == '\r')
    {
        return bad("backslash or control character");
    }
    for part in path.split('/') {
        match part {
            "" => return bad("empty component"),
            "." | ".." => return bad("dot component"),
            _ if part.len() > MAX_NAME => return bad("a name in it is too long"),
            _ if is_git_name(part) => return bad("git keeps this name for itself"),
            _ => {}
        }
    }
    if is_server_managed(path) {
        return bad("managed by the server");
    }
    if canonical(path) != path {
        return bad("not in canonical form (composed accents, plain spaces)");
    }
    Ok(())
}

/// Names git refuses to store, because on some disks they are `.git`: other
/// case, Windows' short name, trailing dots and spaces, streams, and letters
/// a Mac doesn't see. (Mirrored by `invalidPath` in the plugin.)
fn is_git_name(part: &str) -> bool {
    let seen: String = part
        .chars()
        .filter(|c| {
            !matches!(*c, '\u{200c}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{206a}'..='\u{206f}' | '\u{feff}')
        })
        .collect();
    let name = seen.split(':').next().unwrap_or("");
    let name = name.trim_end_matches([' ', '.']).to_ascii_lowercase();
    name == ".git" || name == "git~1"
}

pub fn is_server_managed(path: &str) -> bool {
    SERVER_MANAGED.contains(&path)
}

pub fn extension(path: &str) -> Option<String> {
    let name = path.rsplit('/').next()?;
    let (stem, ext) = name.rsplit_once('.')?;
    if stem.is_empty() || ext.is_empty() {
        return None;
    }
    Some(ext.to_ascii_lowercase())
}

#[derive(Debug, Clone)]
pub struct LfsRules {
    extensions: Vec<String>,
}

impl Default for LfsRules {
    fn default() -> Self {
        Self::new(DEFAULT_LFS_EXTENSIONS.iter().map(|s| s.to_string()))
    }
}

impl LfsRules {
    pub fn new(exts: impl IntoIterator<Item = String>) -> Self {
        let mut extensions: Vec<String> =
            exts.into_iter().map(|e| e.to_ascii_lowercase()).collect();
        extensions.sort();
        extensions.dedup();
        Self { extensions }
    }

    pub fn is_lfs(&self, path: &str) -> bool {
        extension(path).is_some_and(|e| self.extensions.contains(&e))
    }

    /// `.gitattributes` content matching [`Self::is_lfs`], case-insensitive
    /// so that `IMG_0001.HEIC` from the iPhone is caught too.
    pub fn gitattributes(&self) -> String {
        let mut out = String::from("# Managed by vaultd. Attachments are stored in git-lfs.\n");
        for ext in &self.extensions {
            let pattern: String = ext
                .chars()
                .map(|c| {
                    if c.is_ascii_alphabetic() {
                        format!("[{}{}]", c.to_ascii_lowercase(), c.to_ascii_uppercase())
                    } else {
                        c.to_string()
                    }
                })
                .collect();
            out.push_str(&format!(
                "*.{pattern} filter=lfs diff=lfs merge=lfs -text\n"
            ));
        }
        out
    }
}

/// True for content git would call text: no NUL byte in the first 8000 bytes.
pub fn looks_like_text(bytes: &[u8]) -> bool {
    !bytes[..bytes.len().min(8000)].contains(&0)
}

/// Text files where a conflict is shown with git-style markers inside the
/// file. Everything else (settings JSON, canvases, binaries) gets a
/// conflict copy beside it, because markers would break it.
pub fn takes_conflict_markers(path: &str) -> bool {
    !is_drawing(path) && matches!(extension(path).as_deref(), Some("md" | "txt"))
}

/// Excalidraw keeps a drawing as packed data inside a note. Merging two
/// versions line by line would break it, so they are kept side by side.
pub fn is_drawing(path: &str) -> bool {
    path.to_ascii_lowercase().ends_with(".excalidraw.md")
}

/// Markdown files get the truncation guard.
pub fn is_note(path: &str) -> bool {
    extension(path).as_deref() == Some("md")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_paths() {
        for ok in [
            "a.md",
            "Folder/Note.md",
            ".obsidian/app.json",
            "a b/c (1).md",
            "日本/メモ.md",
        ] {
            assert!(validate(ok).is_ok(), "{ok}");
        }
        for bad in [
            "",
            "/a.md",
            "a/",
            "a//b",
            "./a",
            "a/../b",
            ".git/config",
            "x/.GIT/y",
            "a\\b",
            "a\nb",
            ".gitattributes",
            "Shot 1\u{202f}PM.png",
            "a\u{a0}b.md",
            "Cafe\u{301}.md",
            &"é".repeat(128),
        ] {
            assert!(validate(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn canonical_names() {
        assert_eq!(canonical("Cafe\u{301} 1\u{202f}PM.md"), "Café 1 PM.md");
        assert_eq!(canonical("a/b.md"), "a/b.md");
    }

    #[test]
    fn lfs_rules() {
        let r = LfsRules::default();
        assert!(r.is_lfs("Attachments/IMG_1.HEIC"));
        assert!(r.is_lfs("a.pdf"));
        assert!(!r.is_lfs("a.md"));
        assert!(!r.is_lfs(".png"));
        assert!(!r.is_lfs("png"));
        assert!(r.gitattributes().contains("*.[pP][dD][fF] filter=lfs"));
    }

    #[test]
    fn marker_files() {
        assert!(takes_conflict_markers("Daily/a.md"));
        assert!(takes_conflict_markers("notes.TXT"));
        assert!(!takes_conflict_markers(".obsidian/app.json"));
        assert!(!takes_conflict_markers("Board.canvas"));
        assert!(!takes_conflict_markers("pic.png"));
    }

    #[test]
    fn text_detection() {
        assert!(looks_like_text(b"hello\n"));
        assert!(!looks_like_text(b"\x89PNG\0\0"));
    }
}
