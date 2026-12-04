import Foundation
import XCTest
@testable import JokoRemoteCredentials

final class CredentialPrivateStateTests: XCTestCase {
  func testAttemptWindowKeepsItsQuotaAcrossHelperReopensAndResetsOnTheNextBoot() throws {
    let directory = try fixture()
    let boot = UUID()
    for offset in 0..<5 {
      try CredentialAttemptWindow.admit(directory: directory, uptime: 100 + Double(offset), boot: boot)
    }
    XCTAssertThrowsError(try CredentialAttemptWindow.admit(directory: directory, uptime: 159, boot: boot))
    try CredentialAttemptWindow.admit(directory: directory, uptime: 160, boot: boot)
    try CredentialAttemptWindow.admit(directory: directory, uptime: 1, boot: UUID())
  }

  func testFullLegacyWindowMigratesOnceAndThenExpires() throws {
    let directory = try fixture()
    let state = directory.appendingPathComponent("credential-attempt-window.json")
    XCTAssertTrue(FileManager.default.createFile(atPath: state.path,
      contents: Data("[100,101,102,103,104]".utf8), attributes: [.posixPermissions: 0o600]))
    let boot = UUID()
    XCTAssertThrowsError(try CredentialAttemptWindow.admit(directory: directory, uptime: 100, boot: boot))
    XCTAssertThrowsError(try CredentialAttemptWindow.admit(directory: directory, uptime: 159, boot: boot))
    try CredentialAttemptWindow.admit(directory: directory, uptime: 160, boot: boot)
  }

  func testInstalledMarkerReopensAndTheLiveClockAdmitsTheFirstAttempt() throws {
    let directory = try fixture()
    let marker = try InstallationMarker.loadOrCreate(directory: directory)
    XCTAssertEqual(try InstallationMarker.loadOrCreate(directory: directory), marker)
    try CredentialAttemptWindow.admit(directory: directory)
  }

  func testStateDirectoryRequiresUserOnlyPermissions() throws {
    let directory = try fixture()
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: directory.path)
    XCTAssertThrowsError(try InstallationMarker.loadOrCreate(directory: directory))
    XCTAssertThrowsError(try CredentialAttemptWindow.admit(directory: directory, uptime: 100, boot: UUID()))
  }

  func testClearsAnOwnedCredentialBufferBeforeRelease() {
    var bytes = Data([1, 2, 3, 4, 5])
    bytes.wipeCredentialBytes()
    XCTAssertEqual(bytes, Data(repeating: 0, count: 5))
  }

  private func fixture() throws -> URL {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
      attributes: [.posixPermissions: 0o700])
    addTeardownBlock { try FileManager.default.removeItem(at: directory) }
    return directory
  }
}
