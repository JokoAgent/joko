// Adapted from the Apache-2.0 mobile implementation; see third-party/partner-voice/NOTICE.
#import "JokoPartnerPlaybackSpan.h"

@implementation JokoPartnerPlaybackSpan

+ (nullable JokoPartnerPlaybackSpan *)firstPendingIn:(NSArray<JokoPartnerPlaybackSpan *> *)spans
                                       audibleFrame:(int64_t)frame {
  for (JokoPartnerPlaybackSpan *span in spans) {
    if (frame < span.endFrame) return span;
  }
  return nil;
}

- (int64_t)audibleFramesAt:(int64_t)frame {
  return MIN(self.audioFrames, MAX(0, frame - self.startFrame));
}

- (double)playedMillisecondsAt:(int64_t)frame sampleRate:(double)sampleRate {
  return (self.earlierItemFrames + [self audibleFramesAt:frame]) / sampleRate * 1000.0;
}

@end
