//! Sandboxed file search for agent workspaces.
//!
//! Searches file names with glob patterns and optionally scans file contents.
//! The caller resolves the search root through the workspace sandbox first;
//! this module never follows symlinks and skips common heavy directories.

use std::path::{Path, PathBuf};

use regex_lite::Regex;
use walkdir::{DirEntry, WalkDir};

/// Maximum file size considered for content search.
const MAX_CONTENT_FILE_BYTES: u64 = 1024 * 1024;

/// Directories skipped while walking.
const EXCLUDED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".cache",
    ".next",
    "__pycache__",
    ".venv",
    "venv",
];

/// Parameters for a file search.
#[derive(Debug, Clone)]
pub struct SearchParams {
    /// Glob pattern matched against the file name (when it contains no `/`)
    /// or the path relative to the search root.
    pub pattern: String,
    /// Optional literal text to search inside files.
    pub content: Option<String>,
    /// Whether to recurse into subdirectories.
    pub recursive: bool,
    /// Whether glob and content matching are case-sensitive.
    pub case_sensitive: bool,
    /// Whether hidden files and directories are included.
    pub include_hidden: bool,
    /// Maximum number of result lines to return.
    pub max_results: usize,
    /// Prefix used in output paths (`workspace:`, `shared:`, or `state:`).
    pub display_prefix: String,
}

impl Default for SearchParams {
    fn default() -> Self {
        Self {
            pattern: "*".to_string(),
            content: None,
            recursive: true,
            case_sensitive: false,
            include_hidden: false,
            max_results: 100,
            display_prefix: "workspace:".to_string(),
        }
    }
}

/// Search a resolved directory (or a single file) without blocking the async
/// runtime.
pub async fn search(root: &Path, params: SearchParams) -> Result<String, String> {
    let root = root.to_path_buf();
    tokio::task::spawn_blocking(move || search_sync(&root, &params))
        .await
        .map_err(|e| format!("Search task failed: {e}"))?
}

fn search_sync(root: &Path, params: &SearchParams) -> Result<String, String> {
    if !root.exists() {
        return Err(format!("Search path does not exist: {}", root.display()));
    }

    let is_file = root.is_file();
    let base: PathBuf = if is_file {
        root.parent().unwrap_or(root).to_path_buf()
    } else {
        root.to_path_buf()
    };

    let glob = build_glob_regex(&params.pattern, params.case_sensitive)?;
    let needle = params.content.as_ref().map(|c| {
        if params.case_sensitive {
            c.clone()
        } else {
            c.to_lowercase()
        }
    });
    let pattern_has_path = params.pattern.contains('/');
    let max_results = params.max_results.max(1);

    let mut walker = WalkDir::new(root).max_open(64);
    if !params.recursive {
        walker = walker.max_depth(1);
    }

    let mut results: Vec<String> = Vec::new();
    for entry in walker
        .into_iter()
        .filter_entry(|e| should_visit(e, params.include_hidden))
    {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        if entry.file_type().is_symlink() || !entry.file_type().is_file() {
            continue;
        }

        let rel = entry.path().strip_prefix(&base).unwrap_or(entry.path());
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let file_name = entry.file_name().to_string_lossy().to_string();
        let match_target = if pattern_has_path {
            rel_str.as_str()
        } else {
            file_name.as_str()
        };
        if !glob.is_match(match_target) {
            continue;
        }

        let display_path = format!("{}{}", params.display_prefix, rel_str);

        if let Some(ref needle) = needle {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() > MAX_CONTENT_FILE_BYTES {
                continue;
            }
            let Ok(bytes) = std::fs::read(entry.path()) else {
                continue;
            };
            let Ok(text) = String::from_utf8(bytes) else {
                continue;
            };
            for (line_idx, line) in text.lines().enumerate() {
                let haystack = if params.case_sensitive {
                    line.to_string()
                } else {
                    line.to_lowercase()
                };
                if haystack.contains(needle) {
                    results.push(format!(
                        "{}:{}: {}",
                        display_path,
                        line_idx + 1,
                        line.trim()
                    ));
                    if results.len() >= max_results {
                        break;
                    }
                }
            }
        } else {
            results.push(display_path);
        }

        if results.len() >= max_results {
            break;
        }
    }

    if results.is_empty() {
        return Ok(format!(
            "No files matched pattern '{}'{}",
            params.pattern,
            params
                .content
                .as_ref()
                .map(|c| format!(" containing '{c}'"))
                .unwrap_or_default()
        ));
    }

    let mut output = results.join("\n");
    if output.lines().count() >= max_results {
        output.push_str(&format!(
            "\n\n(showing first {max_results}; narrow the pattern or path for more)"
        ));
    }
    Ok(output)
}

/// Keep the walk from descending into hidden or excluded directories and
/// from returning hidden files (unless explicitly requested).
fn should_visit(entry: &DirEntry, include_hidden: bool) -> bool {
    if entry.depth() == 0 {
        return true;
    }
    let name = entry.file_name().to_string_lossy();
    if !include_hidden && name.starts_with('.') {
        return false;
    }
    if entry.file_type().is_dir() && EXCLUDED_DIRS.iter().any(|d| *d == name) {
        return false;
    }
    true
}

fn build_glob_regex(glob: &str, case_sensitive: bool) -> Result<Regex, String> {
    let mut pattern = String::new();
    if !case_sensitive {
        pattern.push_str("(?i)");
    }
    pattern.push('^');

    let chars: Vec<char> = glob.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' => {
                if i + 1 < chars.len() && chars[i + 1] == '*' {
                    pattern.push_str(".*");
                    i += 2;
                    // `**/` should also match zero directories.
                    if i < chars.len() && chars[i] == '/' {
                        i += 1;
                    }
                } else {
                    pattern.push_str("[^/]*");
                    i += 1;
                }
            }
            '?' => {
                pattern.push_str("[^/]");
                i += 1;
            }
            ch => {
                push_escaped(&mut pattern, ch);
                i += 1;
            }
        }
    }
    pattern.push('$');

    Regex::new(&pattern).map_err(|e| format!("Invalid glob pattern '{glob}': {e}"))
}

fn push_escaped(pattern: &mut String, ch: char) {
    if "\\.+*?()|[]{}^$".contains(ch) {
        pattern.push('\\');
    }
    pattern.push(ch);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn setup() -> TempDir {
        let dir = TempDir::new().unwrap();
        fs::create_dir_all(dir.path().join("Projects/alpha")).unwrap();
        fs::create_dir_all(dir.path().join("node_modules/pkg")).unwrap();
        fs::create_dir_all(dir.path().join(".hidden")).unwrap();
        fs::write(dir.path().join("README.md"), "# Root\nRoadmap here\n").unwrap();
        fs::write(
            dir.path().join("Projects/alpha/plan.md"),
            "Project plan\nroadmap item\n",
        )
        .unwrap();
        fs::write(dir.path().join("Projects/notes.txt"), "not markdown\n").unwrap();
        fs::write(dir.path().join("node_modules/pkg/index.md"), "ignored\n").unwrap();
        fs::write(dir.path().join(".hidden/secret.md"), "hidden\n").unwrap();
        dir
    }

    fn params(pattern: &str, content: Option<&str>) -> SearchParams {
        SearchParams {
            pattern: pattern.to_string(),
            content: content.map(String::from),
            ..Default::default()
        }
    }

    #[test]
    fn test_glob_search_returns_prefixed_paths() {
        let dir = setup();
        let output = search_sync(dir.path(), &params("*.md", None)).unwrap();
        assert!(output.contains("workspace:README.md"));
        assert!(output.contains("workspace:Projects/alpha/plan.md"));
        assert!(!output.contains("node_modules"));
        assert!(!output.contains(".hidden"));
        assert!(!output.contains("notes.txt"));
    }

    #[test]
    fn test_path_glob_matches_relative_path() {
        let dir = setup();
        let output = search_sync(dir.path(), &params("Projects/**/*.md", None)).unwrap();
        assert!(output.contains("workspace:Projects/alpha/plan.md"));
        assert!(!output.contains("workspace:README.md"));
    }

    #[test]
    fn test_content_search_is_case_insensitive_by_default() {
        let dir = setup();
        let output = search_sync(dir.path(), &params("*.md", Some("ROADMAP"))).unwrap();
        assert!(output.contains("workspace:README.md:2: Roadmap here"));
        assert!(output.contains("workspace:Projects/alpha/plan.md:2: roadmap item"));
    }

    #[test]
    fn test_content_search_is_case_sensitive_when_requested() {
        let dir = setup();
        let mut p = params("*.md", Some("ROADMAP"));
        p.case_sensitive = true;
        let output = search_sync(dir.path(), &p).unwrap();
        assert!(output.starts_with("No files matched"));
    }

    #[test]
    fn test_include_hidden() {
        let dir = setup();
        let mut p = params("*.md", None);
        p.include_hidden = true;
        let output = search_sync(dir.path(), &p).unwrap();
        assert!(output.contains("workspace:.hidden/secret.md"));
    }

    #[test]
    fn test_max_results_limit() {
        let dir = setup();
        let mut p = params("*.md", None);
        p.max_results = 1;
        let output = search_sync(dir.path(), &p).unwrap();
        assert_eq!(
            output
                .lines()
                .filter(|l| l.starts_with("workspace:"))
                .count(),
            1
        );
        assert!(output.contains("showing first 1"));
    }

    #[test]
    fn test_search_single_file() {
        let dir = setup();
        let file = dir.path().join("README.md");
        let output = search_sync(&file, &params("*.md", None)).unwrap();
        assert!(output.contains("workspace:README.md"));
    }
}
