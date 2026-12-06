#import "RNCWebViewJokoMenu.h"
#import <assert.h>

int main(void) {
  @autoreleasepool {
    NSString *key = @"joko-file-quote";
    NSDictionary *matching = @{@"key": key, @"label": @"Add to conversation"};
    NSDictionary *similar = @{@"key": @"joko-file-quote-more", @"label": @"Other action"};
    __block NSArray<NSDictionary *> *items = @[similar, matching];
    NSDictionary *(^reply)(id) = ^NSDictionary *(id selectedText) {
      return RNCJokoCustomMenuSelectionEvent(items, key, selectedText);
    };

    NSDictionary *expected = @{@"key": key, @"label": @"Add to conversation", @"selectedText": @"Quartz"};
    assert([reply(@"Quartz") isEqualToDictionary:expected]);
    items = @[similar];
    assert(reply(@"Quartz") == nil);
    items = @[];
    assert(reply(@"Quartz") == nil);
    items = nil;
    assert(reply(@"Quartz") == nil);
    NSLog(@"A selection reply cannot deliver a custom menu action that has been withdrawn.");

    items = @[matching];
    assert(reply(nil) == nil);
    assert(reply(@42) == nil);
    items = @[@{@"key": key, @"label": @42}];
    assert(reply(@"Quartz") == nil);
    assert(RNCJokoCustomMenuString(@42) == nil);
    NSLog(@"Only a current exact action with a string label and selection can deliver a reply.");
  }
  return 0;
}
