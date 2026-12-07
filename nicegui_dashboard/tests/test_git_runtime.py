"""Git discovery works in desktop launchers without changing the user's PATH."""
from contextlib import contextmanager
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from nicegui_dashboard import git_runtime


@contextmanager
def environment(**values):
    """Restore only touched keys, including in hosts with protected Git settings."""
    saved = {key: os.environ.get(key) for key in values}
    try:
        for key, value in values.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        yield
    finally:
        for key, value in saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


class GitRuntimeTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory(prefix="dashboard-git-discovery-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.git = self.root / "Git installation" / "cmd" / "git.exe"
        self.git.parent.mkdir(parents=True)
        self.git.write_bytes(b"fixture executable; never run")

    def test_explicit_executable_wins_over_path_and_fallback(self):
        with environment(UAV_GIT_EXE=str(self.git)), patch.object(git_runtime.shutil, "which") as lookup:
            self.assertEqual(Path(git_runtime.git_executable()), self.git.resolve())
        lookup.assert_not_called()

    def test_invalid_explicit_setting_is_not_silently_ignored(self):
        missing = self.root / "missing" / "git.exe"
        with environment(UAV_GIT_EXE=str(missing)), patch.object(git_runtime.shutil, "which", return_value=str(self.git)):
            with self.assertRaises(FileNotFoundError):
                git_runtime.git_executable()

    def test_directory_is_not_accepted_as_explicit_executable(self):
        with environment(UAV_GIT_EXE=str(self.git.parent)):
            with self.assertRaises(FileNotFoundError):
                git_runtime.git_executable()

    def test_existing_path_git_has_priority_over_installation_scan(self):
        with environment(UAV_GIT_EXE=None), patch.object(git_runtime.shutil, "which", return_value=str(self.git)), \
                patch.object(git_runtime, "_windows_candidates") as candidates:
            self.assertEqual(Path(git_runtime.git_executable()), self.git.resolve())
        candidates.assert_not_called()

    def test_empty_path_finds_existing_fallback_and_skips_missing_candidates(self):
        with environment(UAV_GIT_EXE=None, PATH=""), patch.object(git_runtime.shutil, "which", return_value=None), \
                patch.object(git_runtime, "_windows_candidates", return_value=iter([self.root / "absent.exe", self.git])):
            self.assertEqual(Path(git_runtime.git_executable()), self.git.resolve())

    def test_missing_git_has_explicit_failure(self):
        with environment(UAV_GIT_EXE=None, PATH=""), patch.object(git_runtime.shutil, "which", return_value=None), \
                patch.object(git_runtime, "_windows_candidates", return_value=iter([self.root / "absent.exe"])):
            with self.assertRaises(FileNotFoundError):
                git_runtime.git_executable()

    def test_environment_scopes_repository_and_preserves_unrelated_values(self):
        original_path = str(self.root / "unrelated programs")
        scoped = dict(GIT_DIR="wrong.git", GIT_WORK_TREE="wrong", GIT_INDEX_FILE="wrong.index",
                      GIT_COMMON_DIR="wrong.common", PATH=original_path, DASHBOARD_TEST_SENTINEL="keep")
        with environment(**scoped):
            result = git_runtime.git_environment(str(self.git), GIT_NO_LAZY_FETCH="1")
            for key in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"):
                self.assertNotIn(key, result)
                self.assertEqual(os.environ[key], scoped[key])
            entries = result["PATH"].split(os.pathsep)
            self.assertIn(str(self.git.parent), entries)
            self.assertIn(original_path, entries)
            self.assertEqual(result["DASHBOARD_TEST_SENTINEL"], "keep")
            self.assertEqual(result["GIT_TERMINAL_PROMPT"], "0")
            self.assertEqual(result["GCM_INTERACTIVE"], "Never")
            self.assertEqual(result["GIT_NO_LAZY_FETCH"], "1")
            self.assertEqual(os.environ["PATH"], original_path)

    def test_git_helpers_are_available_without_system_path(self):
        (self.git.parent.parent / "bin").mkdir()
        (self.git.parent.parent / "usr" / "bin").mkdir(parents=True)
        with environment(PATH=""), patch.object(git_runtime, "git_executable", return_value=str(self.git)):
            result = git_runtime.git_environment()
        entries = [Path(item) for item in result["PATH"].split(os.pathsep) if item]
        self.assertIn(self.git.parent, entries)
        self.assertIn(self.git.parent.parent / "bin", entries)
        self.assertIn(self.git.parent.parent / "usr" / "bin", entries)

    @unittest.skipUnless(os.name == "nt", "Windows desktop integration")
    def test_installed_git_runs_when_desktop_has_no_git_on_path(self):
        # No repository, clone, fetch, configuration, or research execution occurs.
        with environment(UAV_GIT_EXE=None, PATH=""), patch.object(git_runtime.shutil, "which", return_value=None):
            try:
                executable = git_runtime.git_executable()
            except FileNotFoundError:
                self.skipTest("No installed Windows Git available for integration")
            self.assertTrue(Path(executable).is_absolute())
            result = subprocess.run([executable, "--version"], env=git_runtime.git_environment(executable),
                                    capture_output=True, text=True, timeout=15,
                                    creationflags=subprocess.CREATE_NO_WINDOW)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("git version", result.stdout)


if __name__ == "__main__":
    unittest.main()
