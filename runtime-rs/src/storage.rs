//! Crash-safe atomic persistence for `.rbc` bytecode (`active.rbc` + `active.rbc.prev`).

use crate::vm::bytecode::VerifiedProgram;
use crate::vm::verifier::verify_rbc;
use std::fs::{self, File};
use std::io::Write;
use std::path::Path;

fn write_atomic_file(target: &Path, tmp_name: &str, bytes: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| format!("Invalid target path {}", target.display()))?;
    let tmp_path = parent.join(tmp_name);
    {
        let mut f = File::create(&tmp_path)
            .map_err(|e| format!("Failed to create {}: {}", tmp_path.display(), e))?;
        f.write_all(bytes)
            .map_err(|e| format!("Failed to write {}: {}", tmp_path.display(), e))?;
        f.sync_all()
            .map_err(|e| format!("Failed to fsync {}: {}", tmp_path.display(), e))?;
    }
    fs::rename(&tmp_path, target)
        .map_err(|e| format!("Failed to rename {} -> {}: {}", tmp_path.display(), target.display(), e))?;
    Ok(())
}

pub fn save_active_rbc(data_dir: &Path, bytes: &[u8]) -> Result<(), String> {
    fs::create_dir_all(data_dir)
        .map_err(|e| format!("Failed to create {}: {}", data_dir.display(), e))?;

    let active_path = data_dir.join("active.rbc");
    let prev_path = data_dir.join("active.rbc.prev");

    if active_path.exists() {
        let existing = fs::read(&active_path)
            .map_err(|e| format!("Failed to read existing {}: {}", active_path.display(), e))?;
        write_atomic_file(&prev_path, "active.rbc.prev.tmp", &existing)?;
    }

    write_atomic_file(&active_path, "active.rbc.tmp", bytes)?;

    #[cfg(unix)]
    {
        let dir = File::open(data_dir)
            .map_err(|e| format!("Failed to open dir {} for fsync: {}", data_dir.display(), e))?;
        dir.sync_all()
            .map_err(|e| format!("Failed to fsync dir {}: {}", data_dir.display(), e))?;
    }

    Ok(())
}

pub fn load_active_rbc(data_dir: &Path) -> Result<Option<VerifiedProgram>, String> {
    let active_path = data_dir.join("active.rbc");
    if !active_path.exists() {
        return Ok(None);
    }
    let bytes = fs::read(&active_path)
        .map_err(|e| format!("Failed to read {}: {}", active_path.display(), e))?;
    verify_rbc(&bytes)
        .map(Some)
        .map_err(|errs| format!("Persisted {} failed verification: {}", active_path.display(), errs.join("; ")))
}
