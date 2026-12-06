#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface JokoPartnerPlaybackSpan : NSObject
@property(nonatomic, copy) NSString *itemId;
@property(nonatomic) int64_t startFrame;
@property(nonatomic) int64_t endFrame;
@property(nonatomic) int64_t earlierItemFrames;
@property(nonatomic) int64_t audioFrames;
@property(nonatomic, strong, nullable) NSNumber *providerSampleOffset;

+ (nullable JokoPartnerPlaybackSpan *)firstPendingIn:(NSArray<JokoPartnerPlaybackSpan *> *)spans
                                       audibleFrame:(int64_t)frame;
+ (NSDictionary<NSString *, id> *)stopPositionIn:(NSArray<JokoPartnerPlaybackSpan *> *)spans
                                   audibleFrame:(int64_t)frame
                                        sampleRate:(double)sampleRate
                                     scheduledAudio:(BOOL)scheduledAudio
                                interruptedPosition:(nullable NSDictionary<NSString *, id> *)interruptedPosition;
- (int64_t)audibleFramesAt:(int64_t)frame;
- (double)playedMillisecondsAt:(int64_t)frame sampleRate:(double)sampleRate;
@end

NS_ASSUME_NONNULL_END
