import UserNotifications

public enum MenuNotification {
  public static let updateRequestId = "update-required"
  static let viewUpdateActionId = "view-update"

  public static var updateCategory: UNNotificationCategory {
    UNNotificationCategory(
      identifier: updateRequestId,
      actions: [
        UNNotificationAction(identifier: viewUpdateActionId, title: SharedCopy.viewUpdate, options: [.foreground])
      ],
      intentIdentifiers: [])
  }

  public static func updateContent(_ alert: UpdateAlert, quietly: Bool) -> UNNotificationContent {
    let content = UNMutableNotificationContent()
    content.title = alert.title
    content.body = alert.body
    content.categoryIdentifier = updateCategory.identifier
    content.interruptionLevel = quietly ? .passive : .active
    return content
  }

  public static func shownWhileActive(_ content: UNNotificationContent) -> UNNotificationPresentationOptions {
    content.interruptionLevel == .passive ? [.list] : [.banner, .list]
  }

  public static func action(request: String, response: String) -> MenuLayoutAction? {
    switch (request, response) {
    case (_, UNNotificationDismissActionIdentifier): return nil
    case (updateRequestId, _): return .openSettings(.about, checkForUpdates: true)
    default: return .openApp
    }
  }
}
