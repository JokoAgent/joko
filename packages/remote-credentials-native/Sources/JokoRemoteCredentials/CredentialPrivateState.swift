import Darwin
import Foundation

enum CredentialPrivateState {
  static func openDirectory(_ directory: URL) throws -> Int32 {
    let descriptor = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard descriptor >= 0 else { throw CredentialError.unavailable }
    var info = stat()
    guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFDIR,
      info.st_uid == getuid(), info.st_mode & 0o077 == 0 else {
      close(descriptor)
      throw CredentialError.unavailable
    }
    return descriptor
  }

  static func openFile(in directory: Int32, name: String, flags: Int32) -> Int32 {
    name.withCString { openat(directory, $0, flags | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0o600) }
  }

  static func requireFile(_ descriptor: Int32, in directory: Int32, named name: String, maximumBytes: Int) throws {
    var current = stat(), named = stat()
    guard fstat(descriptor, &current) == 0,
      fstatat(directory, name, &named, AT_SYMLINK_NOFOLLOW) == 0,
      current.st_dev == named.st_dev, current.st_ino == named.st_ino,
      current.st_mode & S_IFMT == S_IFREG, current.st_nlink == 1, named.st_nlink == 1,
      current.st_uid == getuid(), current.st_mode & 0o077 == 0,
      current.st_size >= 0, current.st_size <= off_t(maximumBytes) else {
      throw CredentialError.unavailable
    }
  }
}
