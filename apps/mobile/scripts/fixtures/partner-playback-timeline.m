#import "JokoPartnerPlaybackSpan.h"
#import "JokoPartnerPlaybackEnqueueResult.h"
#import <assert.h>
#import <math.h>

static JokoPartnerPlaybackSpan *makeSpan(NSString *itemId, int64_t startFrame, int64_t length) {
  JokoPartnerPlaybackSpan *span = [JokoPartnerPlaybackSpan new];
  span.itemId = itemId;
  span.startFrame = startFrame;
  span.endFrame = startFrame + length;
  span.audioFrames = length;
  return span;
}

int main(void) {
  @autoreleasepool {
    assert(JokoPartnerPlaybackNeedsEngineRecovery(JokoPartnerPlaybackEnqueueResultEngineStopped, YES));
    assert(!JokoPartnerPlaybackNeedsEngineRecovery(JokoPartnerPlaybackEnqueueResultEngineStopped, NO));
    assert(!JokoPartnerPlaybackNeedsEngineRecovery(JokoPartnerPlaybackEnqueueResultRejected, YES));
    assert(!JokoPartnerPlaybackNeedsEngineRecovery(JokoPartnerPlaybackEnqueueResultAccepted, YES));
    NSLog(@"Partner playback requests voice-engine recovery only for a native engine stop.");

    const double rate = 24000;
    JokoPartnerPlaybackSpan *first = makeSpan(@"first", 0, 24000);
    JokoPartnerPlaybackSpan *second = makeSpan(@"second", 72000, 48000);
    NSArray *turns = @[first, second];
    assert([JokoPartnerPlaybackSpan firstPendingIn:turns audibleFrame:78000] == second);
    assert(fabs([second playedMillisecondsAt:78000 sampleRate:rate] - 250) < 0.01);
    assert([second audibleFramesAt:48000] == 0);
    // The audio clock can reach the end before the completion block removes the span.
    assert([JokoPartnerPlaybackSpan firstPendingIn:turns audibleFrame:120000] == nil);
    assert([JokoPartnerPlaybackSpan firstPendingIn:turns audibleFrame:130000] == nil);

    JokoPartnerPlaybackSpan *itemA = makeSpan(@"A", 0, 36000);
    JokoPartnerPlaybackSpan *itemB = makeSpan(@"B", 36000, 36000);
    NSArray *queued = @[itemA, itemB];
    assert([JokoPartnerPlaybackSpan firstPendingIn:queued audibleFrame:9600] == itemA);
    assert(fabs([itemA playedMillisecondsAt:9600 sampleRate:rate] - 400) < 0.01);
    assert([JokoPartnerPlaybackSpan firstPendingIn:queued audibleFrame:36000] == itemB);
    assert([itemB playedMillisecondsAt:36000 sampleRate:rate] == 0);

    JokoPartnerPlaybackSpan *continued = makeSpan(@"B", 72000, 12000);
    continued.earlierItemFrames = itemB.audioFrames;
    assert(fabs([continued playedMillisecondsAt:78000 sampleRate:rate] - 1750) < 0.01);
    NSLog(@"Partner playback timeline verified across idle, queued and completed audio.");
  }
  return 0;
}
