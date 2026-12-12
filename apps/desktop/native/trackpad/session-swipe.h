#pragma once

// Local, indirect contacts only. Never infer two fingers from a wheel or a
// system swipe; an ambiguous sequence leaves the application history alone.
namespace joko {
enum class SwipePhase { Ignore, Begin, End, Cancel };

struct SessionSwipe {
  bool pair = false;
  unsigned fingers = 0;
  bool tainted = false;
  bool pending = false;
  bool scrolling = false;

  constexpr SwipePhase cancel() {
    const bool notify = scrolling;
    pending = false;
    scrolling = false;
    pair = false;
    tainted = fingers != 0;
    return notify ? SwipePhase::Cancel : SwipePhase::Ignore;
  }
  constexpr SwipePhase contacts(unsigned count, bool cancelled) {
    fingers = count;
    if (cancelled || count > 2) return cancel();
    if (!count) tainted = false;
    pair = count == 2 && !tainted;
    return tryStart();
  }
  constexpr SwipePhase begin(bool allowed) {
    if (!allowed || tainted || scrolling || pending) return cancel();
    pending = true;
    return tryStart();
  }
  constexpr SwipePhase tryStart() {
    if (!pending || !pair) return SwipePhase::Ignore;
    pending = false;
    scrolling = true;
    return SwipePhase::Begin;
  }
  constexpr SwipePhase end() {
    const bool finish = scrolling;
    pending = false;
    scrolling = false;
    pair = false;
    return finish ? SwipePhase::End : SwipePhase::Ignore;
  }
};

// The native workflow compiles these invariants for both macOS architectures.
static_assert([] {
  SessionSwipe swipe;
  if (swipe.begin(true) != SwipePhase::Ignore) return false;
  if (swipe.end() != SwipePhase::Ignore) return false;
  if (swipe.begin(true) != SwipePhase::Ignore || swipe.contacts(2, false) != SwipePhase::Begin) return false;
  if (swipe.cancel() != SwipePhase::Cancel || swipe.end() != SwipePhase::Ignore) return false;
  swipe.contacts(0, false);
  swipe.cancel(); // Ordinary clicks and momentum after lift cannot poison the next gesture.
  swipe.contacts(2, false);
  if (swipe.begin(true) != SwipePhase::Begin) return false;
  if (swipe.contacts(3, false) != SwipePhase::Cancel) return false;
  swipe.contacts(2, false);
  if (swipe.begin(true) != SwipePhase::Ignore || swipe.end() != SwipePhase::Ignore) return false;
  swipe.contacts(0, false);
  swipe.contacts(2, false);
  if (swipe.begin(false) != SwipePhase::Ignore) return false;
  swipe.contacts(0, false);
  swipe.contacts(2, false);
  if (swipe.begin(true) != SwipePhase::Begin || swipe.cancel() != SwipePhase::Cancel) return false;
  if (swipe.end() != SwipePhase::Ignore) return false;
  swipe.contacts(0, false);
  swipe.contacts(2, false);
  if (swipe.begin(true) != SwipePhase::Begin) return false;
  swipe.contacts(0, false);
  return swipe.end() == SwipePhase::End && swipe.end() == SwipePhase::Ignore;
}());
}
