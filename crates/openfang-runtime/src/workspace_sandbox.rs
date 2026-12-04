//! Workspace filesystem sandboxing.
//!
//! Confines agent file operations to their workspace directory, an optional
//! shared team workspace, and an optional private state directory. Prevents
//! path traversal, symlink escapes, and access outside those roots.

use std::path::{Path, PathBuf};

/// Logical root selected by a path prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathRoot {
    Workspace,
    Shared,
    State,
}

/// Resolve a logical path with an optional `prefix:` into the corresponding
/// root directory. If no known prefix is present, the path is treated as
/// relative to (or absolute inside) the agent workspace.
///
/// Supported prefixes:
/// - `workspace:`   → `workspace_root`
/// - `shared:`      → `shared_root` (error if not configured)
/// - `state:`       → `state_dir` (error if not configured)
/// - No prefix      → `workspace_root`
///
/// Only the exact prefixes above are recognized. Other text before a colon
/// (for example a Windows drive letter) is left untouched as a literal path.
pub fn resolve_prefix_root(
    path: &str,
    workspace_root: &Path,
    shared_root: Option<&Path>,
    state_dir: Option<&Path>,
) -> Result<(String, PathBuf, PathRoot), String> {
    if let Some((prefix, inner)) = path.split_once(':') {
        match prefix {
            "workspace" => {
                return Ok((
                    inner.to_string(),
                    workspace_root.to_path_buf(),
                    PathRoot::Workspace,
                ));
            }
            "shared" => {
                let root = shared_root.ok_or_else(|| {
                    "shared: prefix used but shared workspace root is not configured".to_string()
                })?;
                return Ok((inner.to_string(), root.to_path_buf(), PathRoot::Shared));
            }
            "state" => {
                let root = state_dir.ok_or_else(|| {
                    "state: prefix used but agent has no state directory".to_string()
                })?;
                return Ok((inner.to_string(), root.to_path_buf(), PathRoot::State));
            }
            _ => {}
        }
    }

    Ok((
        path.to_string(),
        workspace_root.to_path_buf(),
        PathRoot::Workspace,
    ))
}

/// Canonicalize a path, tolerating missing trailing components.
///
/// Walks up to the nearest existing ancestor, canonicalizes it (which resolves
/// symlinks), then re-appends the missing tail. This lets callers create new
/// nested paths while still validating the existing part of the path.
pub(crate) fn canonicalize_allow_missing(candidate: &Path) -> Result<PathBuf, String> {
    if candidate.exists() {
        return candidate
            .canonicalize()
            .map_err(|e| format!("Failed to resolve path: {e}"));
    }

    let mut existing = candidate.to_path_buf();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while !existing.exists() {
        let parent = existing
            .parent()
            .ok_or_else(|| "Invalid path: no existing ancestor".to_string())?;
        let name = existing
            .file_name()
            .ok_or_else(|| "Invalid path: no filename component".to_string())?;
        tail.push(name.to_os_string());
        existing = parent.to_path_buf();
    }

    let canon_existing = existing
        .canonicalize()
        .map_err(|e| format!("Failed to resolve ancestor directory: {e}"))?;
    let mut resolved = canon_existing;
    for segment in tail.into_iter().rev() {
        resolved.push(segment);
    }
    Ok(resolved)
}

/// Resolve a user-supplied path within a workspace sandbox.
///
/// - Rejects `..` components outright.
/// - Relative paths are joined with the resolved root.
/// - Absolute paths are checked against the resolved root,
///   and optionally the shared workspace root, after canonicalization.
/// - For new paths: canonicalizes the nearest existing ancestor and appends
///   the missing tail.
/// - The final canonical path must start with one of the allowed roots.
pub fn resolve_sandbox_path(
    user_path: &str,
    workspace_root: &Path,
    shared_root: Option<&Path>,
) -> Result<PathBuf, String> {
    let path = Path::new(user_path);

    // Reject any `..` components
    for component in path.components() {
        if matches!(component, std::path::Component::ParentDir) {
            return Err("Path traversal denied: '..' components are forbidden".to_string());
        }
    }

    // Build the candidate path
    let candidate = if path.is_absolute() {
        path.to_path_buf()
    } else {
        workspace_root.join(path)
    };

    // Canonicalize the workspace root
    let canon_root = workspace_root
        .canonicalize()
        .map_err(|e| format!("Failed to resolve workspace root: {e}"))?;

    // Canonicalize the candidate, tolerating missing trailing components so
    // callers can create new nested files and directories.
    let canon_candidate = canonicalize_allow_missing(&candidate)?;

    // Verify the canonical path is inside the individual workspace
    if canon_candidate.starts_with(&canon_root) {
        return Ok(canon_candidate);
    }

    // Also check the shared workspace root if configured
    if let Some(shared) = shared_root {
        if let Ok(canon_shared) = shared.canonicalize() {
            if canon_candidate.starts_with(&canon_shared) {
                return Ok(canon_candidate);
            }
        }
    }

    Err(format!(
        "Access denied: path '{user_path}' resolves outside the allowed roots. \
         Use a relative path, `workspace:`, `shared:`, or `state:` to target an \
         allowed location."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn test_relative_path_inside_workspace() {
        let dir = TempDir::new().unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::write(data_dir.join("test.txt"), "hello").unwrap();

        let result = resolve_sandbox_path("data/test.txt", dir.path(), None);
        assert!(result.is_ok());
        let resolved = result.unwrap();
        assert!(resolved.starts_with(dir.path().canonicalize().unwrap()));
    }

    #[test]
    fn test_absolute_path_inside_workspace() {
        let dir = TempDir::new().unwrap();
        std::fs::write(dir.path().join("file.txt"), "ok").unwrap();
        let abs_path = dir.path().join("file.txt");

        let result = resolve_sandbox_path(abs_path.to_str().unwrap(), dir.path(), None);
        assert!(result.is_ok());
    }

    #[test]
    fn test_absolute_path_outside_workspace_blocked() {
        let dir = TempDir::new().unwrap();
        let outside = std::env::temp_dir().join("outside_test.txt");
        std::fs::write(&outside, "nope").unwrap();

        let result = resolve_sandbox_path(outside.to_str().unwrap(), dir.path(), None);
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Access denied"));

        let _ = std::fs::remove_file(&outside);
    }

    #[test]
    fn test_dotdot_component_blocked() {
        let dir = TempDir::new().unwrap();
        let result = resolve_sandbox_path("../../../etc/passwd", dir.path(), None);
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Path traversal denied"));
    }

    #[test]
    fn test_nonexistent_file_with_valid_parent() {
        let dir = TempDir::new().unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();

        let result = resolve_sandbox_path("data/new_file.txt", dir.path(), None);
        assert!(result.is_ok());
        let resolved = result.unwrap();
        assert!(resolved.starts_with(dir.path().canonicalize().unwrap()));
        assert!(resolved.ends_with("new_file.txt"));
    }

    #[test]
    fn test_absolute_path_in_shared_workspace_allowed() {
        let dir = TempDir::new().unwrap();
        let shared = TempDir::new().unwrap();
        std::fs::write(shared.path().join("shared_note.txt"), "shared").unwrap();
        let abs_path = shared.path().join("shared_note.txt");

        let result =
            resolve_sandbox_path(abs_path.to_str().unwrap(), dir.path(), Some(shared.path()));
        assert!(result.is_ok());
    }

    #[test]
    fn test_absolute_path_outside_shared_workspace_blocked() {
        let dir = TempDir::new().unwrap();
        let shared = TempDir::new().unwrap();
        let outside = std::env::temp_dir().join("outside_shared_test.txt");
        std::fs::write(&outside, "nope").unwrap();

        let result =
            resolve_sandbox_path(outside.to_str().unwrap(), dir.path(), Some(shared.path()));
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Access denied"));

        let _ = std::fs::remove_file(&outside);
    }

    #[cfg(unix)]
    #[test]
    fn test_symlink_escape_blocked() {
        let dir = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        std::fs::write(outside.path().join("secret.txt"), "secret").unwrap();

        // Create a symlink inside the workspace pointing outside
        let link_path = dir.path().join("escape");
        std::os::unix::fs::symlink(outside.path(), &link_path).unwrap();

        let result = resolve_sandbox_path("escape/secret.txt", dir.path(), None);
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Access denied"));
    }

    #[test]
    fn test_prefix_resolution() {
        let workspace = TempDir::new().unwrap();
        let shared = TempDir::new().unwrap();
        let state = TempDir::new().unwrap();

        let (inner, root, kind) = resolve_prefix_root(
            "shared:Projects/plan.md",
            workspace.path(),
            Some(shared.path()),
            Some(state.path()),
        )
        .unwrap();
        assert_eq!(inner, "Projects/plan.md");
        assert_eq!(root, shared.path());
        assert_eq!(kind, PathRoot::Shared);

        let (inner, root, kind) = resolve_prefix_root(
            "state:memory/today.md",
            workspace.path(),
            Some(shared.path()),
            Some(state.path()),
        )
        .unwrap();
        assert_eq!(inner, "memory/today.md");
        assert_eq!(root, state.path());
        assert_eq!(kind, PathRoot::State);

        let (inner, root, kind) =
            resolve_prefix_root("workspace:notes.md", workspace.path(), None, None).unwrap();
        assert_eq!(inner, "notes.md");
        assert_eq!(root, workspace.path());
        assert_eq!(kind, PathRoot::Workspace);
    }

    #[test]
    fn test_unknown_prefix_treated_literally() {
        let workspace = TempDir::new().unwrap();
        let (inner, root, kind) =
            resolve_prefix_root("C:\\notes\\todo.md", workspace.path(), None, None).unwrap();
        assert_eq!(inner, "C:\\notes\\todo.md");
        assert_eq!(root, workspace.path());
        assert_eq!(kind, PathRoot::Workspace);
    }

    #[test]
    fn test_missing_shared_or_state_root_errors() {
        let workspace = TempDir::new().unwrap();
        assert!(resolve_prefix_root("shared:foo", workspace.path(), None, None).is_err());
        assert!(resolve_prefix_root("state:foo", workspace.path(), None, None).is_err());
    }
}
