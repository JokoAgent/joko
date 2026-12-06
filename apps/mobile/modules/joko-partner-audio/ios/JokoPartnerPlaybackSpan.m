// Licensed under the Apache License, Version 2.0; see apps/mobile/third-party/partner-voice/NOTICE.
#import "JokoPartnerPlaybackSpan.h"
#import <math.h>

@implementation JokoPartnerPlaybackSpan

+ (nullable JokoPartnerPlaybackSpan *)firstPendingIn:(NSArray<JokoPartnerPlaybackSpan *> *)spans
                                       audibleFrame:(int64_t)frame {
  for (JokoPartnerPlaybackSpan *span in spans) {
    if (frame < span.endFrame) return span;
  }
  return nil;
}

+ (NSDictionary<NSString *, id> *)stopPositionIn:(NSArray<JokoPartnerPlaybackSpan *> *)spans
                                   audibleFrame:(int64_t)frame
                                        sampleRate:(double)sampleRate
                                     scheduledAudio:(BOOL)scheduledAudio
                                interruptedPosition:(nullable NSDictionary<NSString *, id> *)interruptedPosition {
  JokoPartnerPlaybackSpan *span = [self firstPendingIn:spans audibleFrame:frame];
  if (!span) {
    if (!scheduledAudio && interruptedPosition) return interruptedPosition;
    return @{ @"itemId": [NSNull null], @"playedMs": @0 };
  }
  // The first resumed buffer can start farther into the same provider item.
  // Keep the last audible offset until the new playback clock has advanced.
  if (interruptedPosition && frame == 0 && [span.itemId isEqual:interruptedPosition[@"itemId"]]) {
    return interruptedPosition;
  }
  const double playedMs = floor([span playedMillisecondsAt:frame sampleRate:sampleRate]);
  if (span.providerSampleOffset) {
    const int64_t audibleFrames = [span audibleFramesAt:frame];
    const int64_t offset = span.providerSampleOffset.longLongValue + (int64_t)floor(audibleFrames * 24000.0 / sampleRate);
    return @{ @"itemId": span.itemId, @"playedMs": @(playedMs), @"sampleOffset": @(offset) };
  }
  return @{ @"itemId": span.itemId, @"playedMs": @(playedMs) };
}

- (int64_t)audibleFramesAt:(int64_t)frame {
  return MIN(self.audioFrames, MAX(0, frame - self.startFrame));
}

- (double)playedMillisecondsAt:(int64_t)frame sampleRate:(double)sampleRate {
  return (self.earlierItemFrames + [self audibleFramesAt:frame]) / sampleRate * 1000.0;
}

@end
