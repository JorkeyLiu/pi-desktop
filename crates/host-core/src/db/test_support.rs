use std::ops::Deref;
use std::path::{Path, PathBuf};

use super::Database;

/// Test-only owner for a temporary database directory.
///
/// Struct fields drop in declaration order, so `db` is declared before
/// `dir`: the SQLite connection is closed before the `TempDir` removes
/// the directory, on every path out of a test including panic unwind.
///
/// Tests that reopen the database must use [`TestDb::reopen`], which
/// closes the connection first, instead of dropping the owner and
/// keeping a bare path (which would delete the directory).
pub(crate) struct TestDb {
    db: Option<Database>,
    dir: tempfile::TempDir,
}

impl TestDb {
    pub(crate) fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        Self { db: Some(db), dir }
    }

    fn path(&self) -> PathBuf {
        self.dir.path().join("test.sqlite")
    }

    fn dir_path(&self) -> &Path {
        self.dir.path()
    }

    /// Close the connection and reopen the same database file, returning
    /// the live connection. The directory stays alive throughout.
    pub(crate) fn reopen(&mut self) -> &Database {
        self.db = None;
        let path = self.path();
        let db = Database::open(&path).unwrap();
        self.db = Some(db);
        self.db.as_ref().unwrap()
    }
}

impl Deref for TestDb {
    type Target = Database;

    fn deref(&self) -> &Database {
        self.db.as_ref().expect("TestDb connection is open")
    }
}

#[test]
fn test_db_drops_db_before_removing_its_directory() {
    let mut owned = TestDb::new();
    let path = owned.path();
    assert!(path.exists());
    let dir = owned.dir_path().to_path_buf();
    owned.reopen();
    assert!(path.exists());
    drop(owned);
    assert!(!dir.exists(), "TestDb must remove its directory on drop");
}

#[test]
fn test_db_removes_its_directory_on_panic_unwind() {
    let mut captured: Option<PathBuf> = None;
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let owned = TestDb::new();
        captured = Some(owned.dir_path().to_path_buf());
        assert!(captured.as_ref().unwrap().exists());
        panic!("simulated test failure");
    }));
    assert!(result.is_err(), "the simulated panic must be caught");
    let dir = captured.expect("the closure ran");
    assert!(
        !dir.exists(),
        "TestDb must remove its directory during panic unwind"
    );
}
