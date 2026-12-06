#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

void trial_snapshot(void *handle, const char *filename) {
    WKWebView *view = (__bridge WKWebView *)handle;
    NSString *path = [NSString stringWithUTF8String:filename];
    [view takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *image, NSError *error) {
        if (error || !image) {
            NSLog(@"Trial WKWebView snapshot failed: %@", error.localizedDescription);
            return;
        }
        NSBitmapImageRep *bitmap = [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation];
        NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        if (![png writeToFile:path atomically:YES]) {
            NSLog(@"Trial WKWebView snapshot could not write PNG");
        }
    }];
}
