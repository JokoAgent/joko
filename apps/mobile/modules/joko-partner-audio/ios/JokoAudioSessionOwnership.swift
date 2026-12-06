import Foundation

final class JokoAudioSessionOwnership<Configuration: Equatable> {
  private struct ActiveSession {
    let generation: UInt64
    let previous: Configuration
    let installed: Configuration
    var idle: Bool
  }

  private let lock = NSLock()
  private let configuration: () -> Configuration
  private let restore: (Configuration) -> Void
  private let deactivate: () -> Void
  private var generation: UInt64 = 0
  private var active: ActiveSession?

  init(configuration: @escaping () -> Configuration, restore: @escaping (Configuration) -> Void,
       deactivate: @escaping () -> Void) {
    self.configuration = configuration
    self.restore = restore
    self.deactivate = deactivate
  }

  func acquire(replacing lease: UInt64?, idle: Bool, configure: (Bool) throws -> Void) throws -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    if let current = active, current.generation != lease {
      guard !idle && current.idle else {
        throw NSError(domain: "JokoAudioSession", code: 1,
          userInfo: [NSLocalizedDescriptionKey: "The audio session is in use."])
      }
      retire(current)
    }
    let starting = configuration()
    let canReuse = active?.installed == starting
    let previous = canReuse ? (active?.previous ?? starting) : starting
    do {
      try configure(canReuse)
    } catch {
      restore(starting)
      throw error
    }
    generation += 1
    active = ActiveSession(generation: generation, previous: previous, installed: configuration(), idle: idle)
    return generation
  }

  func markIdle(_ lease: UInt64?) {
    lock.lock()
    defer { lock.unlock() }
    guard let lease, active?.generation == lease else { return }
    active?.idle = true
  }

  func release(_ lease: UInt64?) {
    lock.lock()
    defer { lock.unlock() }
    guard let lease, let current = active, current.generation == lease else { return }
    retire(current)
  }

  private func retire(_ current: ActiveSession) {
    active = nil
    guard configuration() == current.installed else { return }
    deactivate()
    restore(current.previous)
  }
}
