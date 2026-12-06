#define main JokoMacOSCaptureMain
#import "../../apps/desktop/native/remote-desktop/macos-capture.m"
#undef main

@interface MaskFixtureWindow : NSObject
@property CGWindowID windowID;
@property CGRect frame;
@end

@implementation MaskFixtureWindow
@end

static id mask(CGWindowID windowID, CGRect frame) {
  MaskFixtureWindow *window = [MaskFixtureWindow new];
  window.windowID = windowID;
  window.frame = frame;
  return window;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc != 2) return 2;
    NSString *scenario = @(argv[1]);
    CGRect selected = CGRectMake(0, 0, 1440, 900);
    id secondary = mask(102, CGRectMake(-1280, 0, 1280, 800));
    id unrelated = mask(103, selected);
    id primary = mask(101, selected);
    NSArray<SCWindow *> *available;
    if ([scenario isEqualToString:@"selected"]) {
      available = @[secondary, unrelated, primary];
    } else if ([scenario isEqualToString:@"secondary-only"]) {
      available = @[secondary, unrelated];
    } else if ([scenario isEqualToString:@"partial-selected"]) {
      available = @[secondary, unrelated, mask(101, CGRectMake(0, 0, 1439, 900))];
    } else {
      return 2;
    }
    NSArray<SCWindow *> *excluded = requirePrivacyMasksForDisplay(available, [NSSet setWithArray:@[@101, @102]], selected);
    return [scenario isEqualToString:@"selected"] && [excluded isEqualToArray:@[secondary, primary]] ? 0 : 1;
  }
}
