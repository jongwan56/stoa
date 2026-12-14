#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <math.h>

// Seconds since the last OS-wide keyboard, pointer or HID event, or a negative value when the
// macOS session is locked or not on the active console.
double stoa_system_idle_seconds(void) {
    CFDictionaryRef session = CGSessionCopyCurrentDictionary();
    if (session != NULL) {
        NSDictionary *info = (__bridge_transfer NSDictionary *)session;
        if ([info[@"CGSSessionScreenIsLocked"] boolValue]) return -1.0;
        id onConsole = info[@"kCGSessionOnConsoleKey"];
        if (onConsole != nil && ![onConsole boolValue]) return -1.0;
    }
    double seconds = CGEventSourceSecondsSinceLastEventType(
        kCGEventSourceStateCombinedSessionState,
        kCGAnyInputEventType
    );
    if (!isfinite(seconds) || seconds < 0.0) return -1.0;
    return seconds;
}
