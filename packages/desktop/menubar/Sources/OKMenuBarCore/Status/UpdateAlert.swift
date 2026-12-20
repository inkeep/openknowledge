public struct UpdateAlert: Decodable, Equatable {
  public let title: String
  public let body: String
}

public struct UpdateAlertTracker {
  public enum Step: Equatable {
    case present
    case refresh
    case withdraw
  }

  private enum State {
    case unread
    case clear
    case shown(UpdateAlert)
  }

  private var state = State.unread

  public init() {}

  public var current: UpdateAlert? {
    guard case .shown(let alert) = state else { return nil }
    return alert
  }

  public mutating func step(to alert: UpdateAlert?) -> Step? {
    let before = state
    state = alert.map(State.shown) ?? .clear
    switch (before, alert) {
    case (.shown(let shown), let alert?): return shown == alert ? nil : .refresh
    case (.unread, _?), (.clear, _?): return .present
    case (.unread, nil), (.shown, nil): return .withdraw
    case (.clear, nil): return nil
    }
  }
}
