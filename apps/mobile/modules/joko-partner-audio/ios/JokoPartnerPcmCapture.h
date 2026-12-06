// Licensed under the Apache License, Version 2.0; see apps/mobile/third-party/partner-voice/NOTICE.
#import <AVFoundation/AVFoundation.h>
#import "JokoPartnerPlaybackEnqueueResult.h"

NS_ASSUME_NONNULL_BEGIN
/// Single-producer audio ring + optional full-duplex voice-processing playback.
/// Only copy/downmix runs on the capture render thread; resampling, bridging, and
/// PCM playback scheduling run on the caller's serialized non-realtime queue.
@interface JokoPartnerPcmCapture : NSObject
- (instancetype)init NS_UNAVAILABLE;
- (instancetype)initWithPlaybackQueue:(dispatch_queue_t)playbackQueue;
@property(nonatomic, readonly) AVAudioEngine *engine;
@property(nonatomic, readonly) double inputSampleRate;
@property(nonatomic, readonly) BOOL overflowed;
@property(nonatomic, readonly) BOOL voiceProcessingActive;
@property(nonatomic, assign) BOOL captureMuted;
@property(nonatomic, copy, nullable) void (^onPlaybackLevel)(NSString *itemId, double level, double playedMs);
@property(nonatomic, copy, nullable) void (^onPlaybackFinished)(NSString *itemId, double playedMs);

- (BOOL)startWithSampleRate:(double)sampleRate error:(NSError **)error;
- (BOOL)startWithSampleRate:(double)sampleRate
            voiceProcessing:(BOOL)voiceProcessing
         playbackSampleRate:(double)playbackSampleRate
                      error:(NSError **)error;
- (BOOL)startWithSampleRate:(double)sampleRate
            voiceProcessing:(BOOL)voiceProcessing
         playbackSampleRate:(double)playbackSampleRate
      allowCarRouteFallback:(BOOL)allowCarRouteFallback
                      error:(NSError **)error;
- (NSArray<NSDictionary *> *)drain;
- (JokoPartnerPlaybackEnqueueResult)enqueuePlaybackItemId:(NSString *)itemId
                                                     pcm16:(NSData *)pcm16
                                                sampleRate:(double)sampleRate
                                                      done:(BOOL)done
                                              sampleOffset:(nullable NSNumber *)sampleOffset;
- (NSDictionary<NSString *, id> *)stopPlaybackWithInterruptedPosition:(nullable NSDictionary<NSString *, id> *)interruptedPosition
  NS_SWIFT_NAME(stopPlayback(interruptedPosition:));
- (void)playCueKind:(NSString *)kind;
- (void)stop;
@end
NS_ASSUME_NONNULL_END
