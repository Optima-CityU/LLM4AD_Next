"""Use Windows filesystem handles for no-follow access and workspace locking."""

from __future__ import annotations

import ctypes
import msvcrt
import os
import stat
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from ctypes import wintypes
from pathlib import Path

_GENERIC_READ = 0x80000000
_GENERIC_WRITE = 0x40000000
_FILE_LIST_DIRECTORY = 1
_FILE_SHARE_READ = 1
_FILE_SHARE_WRITE = 2
_OPEN_EXISTING = 3
_OPEN_ALWAYS = 4
_FILE_TYPE_DISK = 1
_FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
_FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
_LOCKFILE_EXCLUSIVE_LOCK = 2
_INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value


class _FileInformation(ctypes.Structure):
    """Represent the Windows BY_HANDLE_FILE_INFORMATION record."""

    _fields_ = [
        ("attributes", wintypes.DWORD),
        ("created", wintypes.FILETIME),
        ("accessed", wintypes.FILETIME),
        ("written", wintypes.FILETIME),
        ("volume", wintypes.DWORD),
        ("size_high", wintypes.DWORD),
        ("size_low", wintypes.DWORD),
        ("links", wintypes.DWORD),
        ("index_high", wintypes.DWORD),
        ("index_low", wintypes.DWORD),
    ]


class _Overlapped(ctypes.Structure):
    """Represent a Windows OVERLAPPED record for locking at byte offset zero."""

    _fields_ = [
        ("internal", ctypes.c_size_t),
        ("internal_high", ctypes.c_size_t),
        ("offset", wintypes.DWORD),
        ("offset_high", wintypes.DWORD),
        ("event", wintypes.HANDLE),
    ]


_kernel = ctypes.WinDLL("kernel32", use_last_error=True)
_kernel.CreateFileW.argtypes = [
    wintypes.LPCWSTR,
    wintypes.DWORD,
    wintypes.DWORD,
    wintypes.LPVOID,
    wintypes.DWORD,
    wintypes.DWORD,
    wintypes.HANDLE,
]
_kernel.CreateFileW.restype = wintypes.HANDLE
_kernel.CloseHandle.argtypes = [wintypes.HANDLE]
_kernel.CloseHandle.restype = wintypes.BOOL
_kernel.GetFileType.argtypes = [wintypes.HANDLE]
_kernel.GetFileType.restype = wintypes.DWORD
_kernel.GetFileInformationByHandle.argtypes = [
    wintypes.HANDLE,
    ctypes.POINTER(_FileInformation),
]
_kernel.GetFileInformationByHandle.restype = wintypes.BOOL
_kernel.LockFileEx.argtypes = [
    wintypes.HANDLE,
    wintypes.DWORD,
    wintypes.DWORD,
    wintypes.DWORD,
    wintypes.DWORD,
    ctypes.POINTER(_Overlapped),
]
_kernel.LockFileEx.restype = wintypes.BOOL
_kernel.UnlockFileEx.argtypes = [
    wintypes.HANDLE,
    wintypes.DWORD,
    wintypes.DWORD,
    wintypes.DWORD,
    ctypes.POINTER(_Overlapped),
]
_kernel.UnlockFileEx.restype = wintypes.BOOL


def _open_handle(path: Path, *, directory: bool, access: int = 0, lock_file: bool = False) -> int:
    """Open the named entry itself and validate its type before use."""
    # A rename into an open directory needs write sharing on the destination parent.
    share = _FILE_SHARE_READ
    if directory or lock_file:
        share |= _FILE_SHARE_WRITE
    handle = _kernel.CreateFileW(
        str(path),
        access,
        share,
        None,
        _OPEN_ALWAYS if lock_file else _OPEN_EXISTING,
        _FILE_FLAG_OPEN_REPARSE_POINT | _FILE_FLAG_BACKUP_SEMANTICS,
        None,
    )
    if handle == _INVALID_HANDLE_VALUE:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if _kernel.GetFileType(handle) != _FILE_TYPE_DISK:
            raise OSError("Source synchronization requires a disk file or directory")
        info = _FileInformation()
        if not _kernel.GetFileInformationByHandle(handle, ctypes.byref(info)):
            raise ctypes.WinError(ctypes.get_last_error())
        if (
            info.attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or bool(info.attributes & stat.FILE_ATTRIBUTE_DIRECTORY) != directory
            or (not directory and info.links != 1)
        ):
            raise OSError("Unsafe source synchronization entry")
    except BaseException:
        _kernel.CloseHandle(handle)
        raise
    return handle


@contextmanager
def directory_handle(path: Path) -> Iterator[None]:
    """Keep a validated directory open without granting delete sharing."""
    handle = _open_handle(path, directory=True, access=_FILE_LIST_DIRECTORY)
    try:
        yield
    finally:
        _kernel.CloseHandle(handle)


@contextmanager
def workspace_directory(path: Path, *, parents: bool) -> Iterator[None]:
    """Validate and hold each ancestor before creating or opening its child."""
    directories = (*reversed(path.parents), path) if parents else (path,)
    with ExitStack() as stack:
        for directory in directories:
            try:
                stack.enter_context(directory_handle(directory))
            except FileNotFoundError:
                directory.mkdir(exist_ok=True)
                stack.enter_context(directory_handle(directory))
        yield


@contextmanager
def _file_descriptor(path: Path, *, lock_file: bool = False) -> Iterator[int]:
    """Transfer ownership of a validated Windows handle to a Python descriptor."""
    access = _GENERIC_READ | _GENERIC_WRITE if lock_file else _GENERIC_READ
    handle = _open_handle(path, directory=False, access=access, lock_file=lock_file)
    flags = os.O_BINARY | (os.O_RDWR if lock_file else os.O_RDONLY)
    try:
        descriptor = msvcrt.open_osfhandle(handle, flags)
    except BaseException:
        _kernel.CloseHandle(handle)
        raise
    try:
        yield descriptor
    finally:
        os.close(descriptor)


def read_file(path: Path) -> bytes:
    """Read through the exact handle validated by the Windows filesystem."""
    with _file_descriptor(path) as descriptor:
        with open(descriptor, "rb", closefd=False) as stream:
            return stream.read()


def file_exists(path: Path) -> bool:
    """Check for a regular metadata file and reject unsafe entries."""
    try:
        handle = _open_handle(path, directory=False)
    except FileNotFoundError:
        return False
    _kernel.CloseHandle(handle)
    return True


@contextmanager
def workspace_lock(path: Path) -> Iterator[None]:
    """Wait for an exclusive lock on the workspace's first lock-file byte."""
    with _file_descriptor(path, lock_file=True) as descriptor:
        handle = msvcrt.get_osfhandle(descriptor)
        region = _Overlapped()
        if not _kernel.LockFileEx(handle, _LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, ctypes.byref(region)):
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            # LockFileEx allows locking past EOF. Initialize the byte under the lock.
            if os.fstat(descriptor).st_size == 0:
                os.write(descriptor, b"\0")
            yield
        finally:
            if not _kernel.UnlockFileEx(handle, 0, 1, 0, ctypes.byref(region)):
                raise ctypes.WinError(ctypes.get_last_error())
