import Foundation

extension Data {
  mutating func wipeCredentialBytes() {
    resetBytes(in: startIndex..<endIndex)
  }
}
