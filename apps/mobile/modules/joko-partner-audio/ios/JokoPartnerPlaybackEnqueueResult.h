#import <Foundation/Foundation.h>

typedef NS_ENUM(NSInteger, JokoPartnerPlaybackEnqueueResult) {
  JokoPartnerPlaybackEnqueueResultRejected,
  JokoPartnerPlaybackEnqueueResultAccepted,
  JokoPartnerPlaybackEnqueueResultEngineStopped,
};

static inline BOOL JokoPartnerPlaybackNeedsEngineRecovery(JokoPartnerPlaybackEnqueueResult result,
                                                          BOOL voiceProcessing) {
  return voiceProcessing && result == JokoPartnerPlaybackEnqueueResultEngineStopped;
}
