use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io;
use std::path::Path;
use std::sync::{Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

const TOO_RECENT_SECONDS: i64 = 2;

type FolderId = (u64, u64);
type ChangeStamp = (i64, i64);

static FLUSHED: Mutex<Option<HashMap<FolderId, ChangeStamp>>> = Mutex::new(None);

trait OpenFolder {
    fn stamp(&self) -> Option<(FolderId, ChangeStamp)>;
    fn flush(&self) -> io::Result<()>;
}

impl OpenFolder for File {
    #[cfg(target_os = "macos")]
    fn stamp(&self) -> Option<(FolderId, ChangeStamp)> {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::MetadataExt;
        let mut filesystem: libc::statfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstatfs(self.as_raw_fd(), &mut filesystem) } != 0 {
            return None;
        }
        let name = unsafe { std::ffi::CStr::from_ptr(filesystem.f_fstypename.as_ptr()) };
        if name != c"apfs" {
            return None;
        }
        let found = self.metadata().ok()?;
        Some((
            (found.dev(), found.ino()),
            (found.ctime(), found.ctime_nsec()),
        ))
    }

    #[cfg(not(target_os = "macos"))]
    fn stamp(&self) -> Option<(FolderId, ChangeStamp)> {
        None
    }

    fn flush(&self) -> io::Result<()> {
        self.sync_all()
    }
}

pub fn flush_folder_and_changed_ancestors(folder: &Path) -> io::Result<()> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |now| now.as_secs() as i64);
    let mut flushed = FLUSHED.lock().unwrap_or_else(PoisonError::into_inner);
    flush_from(folder, flushed.get_or_insert_default(), now, |path| {
        File::open(path)
    })
}

fn flush_from<F: OpenFolder>(
    folder: &Path,
    flushed: &mut HashMap<FolderId, ChangeStamp>,
    now: i64,
    open: impl Fn(&Path) -> io::Result<F>,
) -> io::Result<()> {
    let own = open(folder)?;
    own.flush()?;
    let mut flushed_volumes: HashSet<u64> = own
        .stamp()
        .map(|((volume, _), _)| volume)
        .into_iter()
        .collect();
    for path in folder.ancestors().skip(1) {
        let ancestor = open(path)?;
        let stamp = ancestor.stamp();
        if stamp.is_some_and(|(id, changed)| {
            flushed_volumes.contains(&id.0) && flushed.get(&id) == Some(&changed)
        }) {
            continue;
        }
        ancestor.flush()?;
        flushed_volumes.extend(stamp.map(|((volume, _), _)| volume));
        if let Some((id, changed)) = stamp {
            if now - changed.0 > TOO_RECENT_SECONDS {
                flushed.insert(id, changed);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{flush_from, ChangeStamp, FolderId, OpenFolder, TOO_RECENT_SECONDS};
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::io;
    use std::path::Path;

    const CHANGED_AT: i64 = 1_000;

    #[derive(Default)]
    struct Drive {
        stamps: HashMap<&'static str, (FolderId, ChangeStamp)>,
        fails_to_flush: Option<&'static str>,
        flushes: RefCell<Vec<String>>,
        flushed: HashMap<FolderId, ChangeStamp>,
    }

    struct FakeFolder<'a> {
        path: String,
        drive: &'a Drive,
    }

    impl OpenFolder for FakeFolder<'_> {
        fn stamp(&self) -> Option<(FolderId, ChangeStamp)> {
            self.drive.stamps.get(self.path.as_str()).copied()
        }

        fn flush(&self) -> io::Result<()> {
            if self.drive.fails_to_flush == Some(self.path.as_str()) {
                return Err(io::Error::other("no space"));
            }
            self.drive.flushes.borrow_mut().push(self.path.clone());
            Ok(())
        }
    }

    impl Drive {
        fn with_folders() -> Self {
            let folders = ["/", "/notes", "/notes/deep", "/notes/deep/deeper", "/other"];
            let stamps = folders
                .into_iter()
                .zip(1..)
                .map(|(path, inode)| (path, ((1, inode), (CHANGED_AT, 0))));
            Self {
                stamps: stamps.collect(),
                ..Self::default()
            }
        }

        fn change(&mut self, path: &'static str) {
            self.stamps.get_mut(path).unwrap().1 .1 += 1;
        }

        fn save_at(&mut self, folder: &str, now: i64) -> io::Result<Vec<String>> {
            let mut flushed = std::mem::take(&mut self.flushed);
            let drive = &*self;
            let saved = flush_from(Path::new(folder), &mut flushed, now, |path| {
                let path = path.to_str().unwrap().to_owned();
                Ok(FakeFolder { path, drive })
            });
            self.flushed = flushed;
            saved.map(|()| self.flushes.take())
        }

        fn save(&mut self, folder: &str) -> Vec<String> {
            self.save_at(folder, CHANGED_AT + TOO_RECENT_SECONDS + 1)
                .unwrap()
        }
    }

    #[test]
    fn a_save_flushes_its_own_folder_each_time_and_unchanged_ones_above_once() {
        let mut drive = Drive::with_folders();
        assert_eq!(
            drive.save("/notes/deep/deeper"),
            ["/notes/deep/deeper", "/notes/deep", "/notes", "/"]
        );
        assert_eq!(drive.save("/notes/deep/deeper"), ["/notes/deep/deeper"]);
        assert_eq!(drive.save("/other"), ["/other"]);
        assert_eq!(drive.save("/notes/deep"), ["/notes/deep"]);
    }

    #[test]
    fn a_changed_folder_above_an_unchanged_one_is_flushed() {
        let mut drive = Drive::with_folders();
        drive.save("/notes/deep/deeper");
        drive.change("/");
        assert_eq!(
            drive.save("/notes/deep/deeper"),
            ["/notes/deep/deeper", "/"]
        );
        assert_eq!(drive.save("/notes/deep/deeper"), ["/notes/deep/deeper"]);
    }

    #[test]
    fn a_folder_made_for_a_page_is_flushed_up_to_the_first_unchanged_one() {
        let mut drive = Drive::with_folders();
        drive.save("/notes/deep/deeper");
        drive.change("/notes/deep");
        drive
            .stamps
            .insert("/notes/deep/new", ((1, 50), (CHANGED_AT, 1)));
        drive
            .stamps
            .insert("/notes/deep/new/newer", ((1, 51), (CHANGED_AT, 1)));
        assert_eq!(
            drive.save("/notes/deep/new/newer"),
            ["/notes/deep/new/newer", "/notes/deep/new", "/notes/deep"]
        );
        assert_eq!(
            drive.save("/notes/deep/new/newer"),
            ["/notes/deep/new/newer"]
        );
    }

    #[test]
    fn another_folder_under_the_same_name_is_flushed() {
        let mut drive = Drive::with_folders();
        drive.save("/notes/deep/deeper");
        drive.stamps.get_mut("/notes/deep").unwrap().0 = (1, 60);
        assert_eq!(
            drive.save("/notes/deep/deeper"),
            ["/notes/deep/deeper", "/notes/deep"]
        );
    }

    #[test]
    fn a_save_on_another_volume_still_flushes_the_volume_above_it_once() {
        let mut drive = Drive::with_folders();
        for (inode, path) in (70..).zip(["/notes/deep", "/notes/deep/deeper"]) {
            drive.stamps.get_mut(path).unwrap().0 = (2, inode);
        }
        drive.save("/notes/deep/deeper");
        for _ in 0..2 {
            assert_eq!(
                drive.save("/notes/deep/deeper"),
                ["/notes/deep/deeper", "/notes"]
            );
        }
        assert_eq!(drive.save("/notes"), ["/notes"]);
    }

    #[test]
    fn a_folder_changed_too_recently_to_tell_later_changes_is_not_remembered() {
        let mut drive = Drive::with_folders();
        let everything = ["/notes/deep", "/notes", "/"];
        for _ in 0..2 {
            let saved = drive.save_at("/notes/deep", CHANGED_AT + TOO_RECENT_SECONDS);
            assert_eq!(saved.unwrap(), everything);
        }
        assert_eq!(drive.save("/notes/deep"), everything);
        assert_eq!(drive.save("/notes/deep"), ["/notes/deep"]);
    }

    #[test]
    fn every_folder_is_flushed_each_time_where_stamps_are_not_trusted() {
        let mut drive = Drive::default();
        let everything = ["/notes/deep", "/notes", "/"];
        assert_eq!(drive.save("/notes/deep"), everything);
        assert_eq!(drive.save("/notes/deep"), everything);
    }

    #[test]
    fn a_failed_flush_is_reported_and_tried_again() {
        let mut drive = Drive::with_folders();
        for failing in ["/notes/deep/deeper", "/notes"] {
            drive.fails_to_flush = Some(failing);
            assert!(drive.save_at("/notes/deep/deeper", i64::MAX).is_err());
        }
        drive.fails_to_flush = None;
        drive.flushes.take();
        assert_eq!(
            drive.save("/notes/deep/deeper"),
            ["/notes/deep/deeper", "/notes", "/"]
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_folder_on_a_filesystem_other_than_apfs_has_no_stamp() {
        assert_eq!(std::fs::File::open("/dev").unwrap().stamp(), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn apfs_stamps_a_folder_anew_for_each_change_of_its_names() {
        use std::fs::{create_dir, remove_dir, rename, File};
        let root = tempfile::tempdir().unwrap();
        let (notes, other) = (root.path().join("notes"), root.path().join("other"));
        create_dir(&notes).unwrap();
        create_dir(&other).unwrap();
        let stamps = || [&notes, &other].map(|path| File::open(path).unwrap().stamp().unwrap());
        let made = stamps();
        create_dir(notes.join("deep")).unwrap();
        let filled = stamps();
        rename(notes.join("deep"), other.join("deep")).unwrap();
        let moved = stamps();
        remove_dir(other.join("deep")).unwrap();
        let emptied = stamps();
        assert_ne!(made[0], filled[0]);
        assert_eq!(made[1], filled[1]);
        assert_ne!(filled[0], moved[0]);
        assert_ne!(filled[1], moved[1]);
        assert_eq!(moved[0], emptied[0]);
        assert_ne!(moved[1], emptied[1]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn real_directory_flush_succeeds_for_tempdir_and_propagates_sync_error() {
        use super::flush_folder_and_changed_ancestors;
        use std::fs::File;

        let root = tempfile::tempdir().unwrap();
        flush_folder_and_changed_ancestors(root.path()).unwrap();

        let proc_self = Path::new("/proc/self");
        let direct = File::open(proc_self)
            .expect("Linux runner must expose /proc/self")
            .sync_all()
            .expect_err("sync_all on /proc/self must fail on Linux");
        let through_flush = flush_folder_and_changed_ancestors(proc_self)
            .expect_err("flush_folder_and_changed_ancestors must propagate sync_all errors");
        assert_eq!(through_flush.raw_os_error(), direct.raw_os_error());
    }
}
