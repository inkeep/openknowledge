import Foundation
import Testing
import UserNotifications

@testable import OKMenuBarCore

private func reply(_ key: String = "updateReply") throws -> [String: Any] {
  try #require(try CoreFixture.load().object[key] as? [String: Any])
}

private let roadmap = UpdateAlert(title: "Sync paused for Roadmap", body: "Update to resume syncing.")
private let both = UpdateAlert(title: "Sync paused for Design and Roadmap", body: "Update to resume syncing.")

@Test func aCoreBuiltReplyCarriesTheAlertAndLeavesTheBrainItNamesOutOfTheGenericNotice() throws {
  let view = try #require(MenuView.decode(try reply()))
  #expect(
    view.updateAlert
      == UpdateAlert(
        title: "Sync paused for Team KB",
        body: "Update OpenKnowledge Cloud to resume syncing. Your changes are still on this Mac."))
  #expect(view.cloud.first { $0.name == "Team KB" }?.tone == .warning)
  #expect(view.attention.map(\.name) == ["Design"])
  let quiet = try #require(MenuView.decode(try reply("reply")))
  #expect(quiet.updateAlert == nil)
}

@Test func theAlertIsPresentedOnceHoweverManyViewsRepeatIt() {
  var tracker = UpdateAlertTracker()
  #expect(tracker.step(to: roadmap) == .present)
  #expect(tracker.step(to: roadmap) == nil)
  #expect(tracker.step(to: roadmap) == nil)
  #expect(tracker.current == roadmap)
}

@Test func anAlertThatStartsAfterAQuietViewIsPresented() {
  var tracker = UpdateAlertTracker()
  _ = tracker.step(to: nil)
  #expect(tracker.step(to: roadmap) == .present)
}

@Test func anotherBrainJoiningRefreshesTheAlertInsteadOfPresentingItAgain() {
  var tracker = UpdateAlertTracker()
  _ = tracker.step(to: roadmap)
  #expect(tracker.step(to: both) == .refresh)
  #expect(tracker.current == both)
  #expect(tracker.step(to: both) == nil)
}

@Test func aClearedRequirementWithdrawsTheAlertOnceAndALaterOneIsPresentedAgain() {
  var tracker = UpdateAlertTracker()
  _ = tracker.step(to: roadmap)
  #expect(tracker.step(to: nil) == .withdraw)
  #expect(tracker.current == nil)
  #expect(tracker.step(to: nil) == nil)
  #expect(tracker.step(to: roadmap) == .present)
}

@Test func theFirstViewAfterThisHelperStartsWithdrawsAnAlertAnEarlierHelperLeftDelivered() {
  var tracker = UpdateAlertTracker()
  #expect(tracker.step(to: nil) == .withdraw)
  #expect(tracker.step(to: nil) == nil)
}

@Test func theAlertAndItsButtonDoWhatTheUpdateRowInTheMenuDoes() throws {
  let layout = try #require(MenuLayout.decode(try reply()["layout"]))
  let row = try #require(layout.items.first { $0.label == "Update OpenKnowledge Cloud" })
  #expect(row.action == .openSettings(.about, checkForUpdates: true))
  for response in [UNNotificationDefaultActionIdentifier, MenuNotification.viewUpdateActionId] {
    #expect(MenuNotification.action(request: MenuNotification.updateRequestId, response: response) == row.action)
  }
}

@Test func anotherNotificationOpensTheAppAndDismissingAnyDoesNothing() {
  #expect(
    MenuNotification.action(request: "cloud:acme/kb", response: UNNotificationDefaultActionIdentifier) == .openApp)
  for request in ["cloud:acme/kb", MenuNotification.updateRequestId] {
    #expect(MenuNotification.action(request: request, response: UNNotificationDismissActionIdentifier) == nil)
  }
}

@Test func theAlertOffersViewUpdateThroughItsCategory() throws {
  let category = MenuNotification.updateCategory
  let content = MenuNotification.updateContent(roadmap, quietly: false)
  #expect(content.categoryIdentifier == category.identifier)
  #expect(content.title == roadmap.title && content.body == roadmap.body)
  let action = try #require(category.actions.first)
  #expect(category.actions.count == 1)
  #expect(action.title == "View update")
  #expect(action.identifier == MenuNotification.viewUpdateActionId)
  #expect(action.options.contains(.foreground))
}

@Test func aRefreshedAlertStaysInTheListWithoutABannerEvenWhileThisHelperIsActive() {
  let presented = MenuNotification.updateContent(roadmap, quietly: false)
  let refreshed = MenuNotification.updateContent(both, quietly: true)
  #expect(presented.interruptionLevel == .active)
  #expect(refreshed.interruptionLevel == .passive)
  #expect(MenuNotification.shownWhileActive(presented) == [.banner, .list])
  #expect(MenuNotification.shownWhileActive(refreshed) == [.list])
}
