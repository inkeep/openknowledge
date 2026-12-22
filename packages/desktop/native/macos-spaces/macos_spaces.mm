#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#include <dlfcn.h>
#include <node_api.h>
#include <cstring>

namespace {
using Connection = int (*)();
using Membership = CFArrayRef (*)(int, int, CFArrayRef);
using Displays = CFArrayRef (*)(int);
using Move = void (*)(int, CFArrayRef, uint64_t);

const auto connection = reinterpret_cast<Connection>(dlsym(RTLD_DEFAULT, "CGSMainConnectionID"));
const auto membership = reinterpret_cast<Membership>(dlsym(RTLD_DEFAULT, "CGSCopySpacesForWindows"));
const auto displays = reinterpret_cast<Displays>(dlsym(RTLD_DEFAULT, "CGSCopyManagedDisplaySpaces"));
const auto moveWindows = reinterpret_cast<Move>(dlsym(RTLD_DEFAULT, "CGSMoveWindowsToManagedSpace"));
const bool canMove = connection && membership && displays && moveWindows;

napi_value nullValue(napi_env env) {
  napi_value value;
  return napi_get_null(env, &value) == napi_ok ? value : nullptr;
}

napi_value outcome(napi_env env, const char *name) {
  napi_value value, result;
  if (napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &value) != napi_ok ||
      napi_create_object(env, &result) != napi_ok ||
      napi_set_named_property(env, result, "outcome", value) != napi_ok) return nullptr;
  return result;
}

NSWindow *ownedWindow(napi_env env, napi_value arg) {
  bool buffer = false;
  size_t length = 0;
  void *bytes = nullptr;
  void *handle = nullptr;
  if (napi_is_buffer(env, arg, &buffer) != napi_ok || !buffer ||
      napi_get_buffer_info(env, arg, &bytes, &length) != napi_ok ||
      length != sizeof(handle) || !bytes) return nil;
  std::memcpy(&handle, bytes, sizeof(handle));
  if (!handle) return nil;
  for (NSWindow *candidate in NSApp.windows) {
    NSView *view = candidate.contentView;
    if ((__bridge void *)view == handle && view.window == candidate && candidate.windowNumber > 0)
      return candidate;
  }
  return nil;
}

bool placed(NSWindow *window) {
  return window.isVisible || NSApp.isHidden;
}

bool eligible(NSWindow *window) {
  return placed(window) && !window.isMiniaturized &&
         !(window.styleMask & NSWindowStyleMaskFullScreen) &&
         !(window.collectionBehavior & NSWindowCollectionBehaviorCanJoinAllSpaces);
}

NSArray<NSNumber *> *members(int conn, NSArray *windows) {
  id ids = CFBridgingRelease(membership(conn, 7, (__bridge CFArrayRef)windows));
  if (![ids isKindOfClass:NSArray.class]) return nil;
  for (id number in ids) {
    if (![number isKindOfClass:NSNumber.class]) return nil;
  }
  return ids;
}

NSString *nonempty(id value) {
  return [value isKindOfClass:NSString.class] && [value length] > 0 ? value : nil;
}

struct Space {
  uint64_t number = 0;
  NSString *uuid = nil;
  NSString *display = nil;
};

bool lookup(int conn, uint64_t source, NSString *wanted, Space &match) {
  id screens = CFBridgingRelease(displays(conn));
  if (![screens isKindOfClass:NSArray.class]) return false;
  bool ordinarySource = false;
  unsigned matches = 0;
  for (id screen in screens) {
    if (![screen isKindOfClass:NSDictionary.class]) return false;
    id spaces = screen[@"Spaces"];
    if (![spaces isKindOfClass:NSArray.class]) return false;
    for (id space in spaces) {
      if (![space isKindOfClass:NSDictionary.class]) return false;
      NSNumber *type = space[@"type"];
      NSNumber *number = space[@"ManagedSpaceID"];
      if (![type isKindOfClass:NSNumber.class] || ![number isKindOfClass:NSNumber.class])
        return false;
      if (![type isEqualToNumber:@0]) continue;
      const uint64_t current = number.unsignedLongLongValue;
      if (current == source) ordinarySource = true;
      NSString *uuid = nonempty(space[@"uuid"]);
      if (wanted ? [wanted isEqualToString:uuid] : current == source && uuid) {
        match = {current, uuid, nonempty(screen[@"Display Identifier"])};
        ++matches;
      }
    }
  }
  if (matches != 1 || !ordinarySource) match = {};
  return true;
}

NSString *liveDisplay(NSWindow *window) {
  NSNumber *number = window.screen.deviceDescription[@"NSScreenNumber"];
  if (![number isKindOfClass:NSNumber.class]) return nil;
  CFUUIDRef uuid = CGDisplayCreateUUIDFromDisplayID(number.unsignedIntValue);
  if (!uuid) return nil;
  NSString *identifier = CFBridgingRelease(CFUUIDCreateString(nullptr, uuid));
  CFRelease(uuid);
  return identifier;
}

bool displayMatches(NSWindow *window, NSString *target, NSString *expected) {
  if (![NSScreen screensHaveSeparateSpaces]) return true;
  NSString *live = liveDisplay(window);
  for (NSString *identifier in @[target ?: @"Main", expected ?: @"Main"]) {
    if (![identifier isEqualToString:@"Main"] &&
        (!live || [live caseInsensitiveCompare:identifier] != NSOrderedSame)) return false;
  }
  return true;
}

NSString *readUuid(napi_env env, napi_value arg) {
  char bytes[65];
  size_t length, copied;
  if (napi_get_value_string_utf8(env, arg, nullptr, 0, &length) != napi_ok ||
      length == 0 || length >= sizeof(bytes) ||
      napi_get_value_string_utf8(env, arg, bytes, sizeof(bytes), &copied) != napi_ok ||
      length != copied || std::strlen(bytes) != length) return nil;
  return [NSString stringWithUTF8String:bytes];
}

bool putString(napi_env env, napi_value result, const char *key, NSString *value) {
  const char *utf8 = value.UTF8String;
  napi_value text;
  return utf8 && napi_create_string_utf8(env, utf8, NAPI_AUTO_LENGTH, &text) == napi_ok &&
         napi_set_named_property(env, result, key, text) == napi_ok;
}

enum class Query { Active, Capture, Assignment, Restore };

template<Query query>
napi_value invoke(napi_env env, napi_callback_info info) {
  constexpr bool moving = query == Query::Restore;
  const char *failure = "unavailable";
  auto fallback = [&] { return moving ? outcome(env, failure) : nullValue(env); };
  @autoreleasepool {
    @try {
      if (![NSThread isMainThread]) return fallback();
      napi_value args[4];
      size_t count = 4;
      if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok ||
          (moving ? count < 2 || count > 3 : count != 1)) return fallback();
      NSWindow *window = ownedWindow(env, args[0]);
      if (!window) return fallback();
      napi_value result;
      if constexpr (query == Query::Active) {
        if ((!placed(window) && !window.isMiniaturized) ||
            napi_get_boolean(env, window.isOnActiveSpace, &result) != napi_ok) return fallback();
        return result;
      }
      if (!canMove) return fallback();
      NSString *wanted = moving ? readUuid(env, args[1]) : nil;
      NSString *expected = count == 3 ? readUuid(env, args[2]) : nil;
      if (moving && (!wanted || (count == 3 && !expected))) return fallback();
      if (!eligible(window)) return moving ? outcome(env, "ineligible") : nullValue(env);

      int conn = connection();
      NSArray *windows = @[@(window.windowNumber)];
      NSArray<NSNumber *> *before = members(conn, windows);
      if (!before) return fallback();
      if constexpr (query == Query::Assignment) {
        napi_value assigned, size;
        if (napi_create_object(env, &result) != napi_ok ||
            napi_get_boolean(env, before.count > 0, &assigned) != napi_ok ||
            napi_create_double(env, before.count, &size) != napi_ok ||
            napi_set_named_property(env, result, "assigned", assigned) != napi_ok ||
            napi_set_named_property(env, result, "spaceCount", size) != napi_ok) return fallback();
        return result;
      }
      if (before.count != 1)
        return moving ? outcome(env, before.count ? "ineligible" : "not-assigned") : nullValue(env);
      const uint64_t source = before.firstObject.unsignedLongLongValue;
      Space target;
      if (!lookup(conn, source, wanted, target)) return fallback();
      if constexpr (query == Query::Capture) {
        if (!target.uuid || napi_create_object(env, &result) != napi_ok ||
            !putString(env, result, "spaceUuid", target.uuid) ||
            (target.display && !putString(env, result, "displayUuid", target.display))) return fallback();
        return result;
      }
      if (!target.uuid || !target.number) return outcome(env, "target-missing");
      if (!displayMatches(window, target.display, expected)) return outcome(env, "ineligible");
      if (source == target.number) return outcome(env, "already-there");
      failure = "attempted-unconfirmed";
      moveWindows(conn, (__bridge CFArrayRef)windows, target.number);
      for (int attempt = 0; attempt < 2; ++attempt) {
        NSArray<NSNumber *> *after = members(conn, windows);
        if (after.count == 1 && after.firstObject.unsignedLongLongValue == target.number)
          return outcome(env, "moved");
      }
      return fallback();
    } @catch (...) {
      return fallback();
    }
  }
}
}

NAPI_MODULE_INIT() {
  napi_value supported;
  if (napi_get_boolean(env, canMove, &supported) != napi_ok) return nullptr;
  napi_property_descriptor properties[] = {
    {"isWindowOnActiveSpace", nullptr, invoke<Query::Active>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"captureWindowSpace", nullptr, invoke<Query::Capture>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"isWindowAssignedToSpace", nullptr, invoke<Query::Assignment>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"moveWindowToSpaceUuid", nullptr, invoke<Query::Restore>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"canMoveSpaces", nullptr, nullptr, nullptr, nullptr, supported, napi_default, nullptr},
  };
  return napi_define_properties(env, exports, 5, properties) == napi_ok ? exports : nullptr;
}
