import Darwin

enum InstallationPublish {
  enum Decision {
    case adoptedExisting
    case linkCompleteFile
    case unavailable
  }

  static func decide(errno code: Int32) -> Decision {
    if code == EEXIST { return .adoptedExisting }
    if code == EACCES || code == EPERM || code == EXDEV || code == ENOSYS
      || code == ENOTSUP || code == EOPNOTSUPP {
      return .linkCompleteFile
    }
    return .unavailable
  }
}
