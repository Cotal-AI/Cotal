#import <WebKit/WebKit.h>
#import <objc/runtime.h>

extern void trial_emit(const char *kind, const char *data);

static void report(const char *kind, NSDictionary *fields) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:fields options:0 error:NULL];
    NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    if (json) trial_emit(kind, json.UTF8String);
}

static id value(id object) { return object ?: NSNull.null; }
static void failed(NSString *signal, NSError *error) {
    report("native-load", @{ @"signal": signal, @"url": value(error.userInfo[NSURLErrorFailingURLStringErrorKey]),
        @"domain": error.domain, @"code": @(error.code) });
}
static char observerKey;

@interface TrialObserver : NSObject <WKNavigationDelegate, WKUIDelegate>
@property(nonatomic, weak) id<WKNavigationDelegate> original;
@property(nonatomic, weak) id<WKUIDelegate> originalUI;
@property(nonatomic, weak) WKWebView *view;
@end

@implementation TrialObserver
- (BOOL)respondsToSelector:(SEL)selector {
    return [super respondsToSelector:selector] || [self.original respondsToSelector:selector] || [self.originalUI respondsToSelector:selector];
}
- (id)forwardingTargetForSelector:(SEL)selector {
    if ([self.original respondsToSelector:selector]) return self.original;
    if ([self.originalUI respondsToSelector:selector]) return self.originalUI;
    return [super forwardingTargetForSelector:selector];
}
- (void)webViewDidClose:(WKWebView *)webView {
    report("native-close", @{ @"signal": @"webViewDidClose" });
    if ([self.originalUI respondsToSelector:_cmd]) [self.originalUI webViewDidClose:webView];
}
- (void)observeValueForKeyPath:(NSString *)path ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    if (context == &observerKey) {
        report("source", @{ @"signal": @"URL KVO", @"url": value(self.view.URL.absoluteString) });
    } else {
        [super observeValueForKeyPath:path ofObject:object change:change context:context];
    }
}
- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))handler {
    [self.original webView:view decidePolicyForNavigationAction:action decisionHandler:^(WKNavigationActionPolicy policy) {
        report("native-load", @{ @"signal": @"decidePolicyForNavigationAction", @"url": value(action.request.URL.absoluteString),
            @"mainFrame": action.targetFrame ? @(action.targetFrame.mainFrame) : NSNull.null,
            @"navigationType": @(action.navigationType), @"method": value(action.request.HTTPMethod), @"policy": @(policy) });
        handler(policy);
    }];
}
- (void)webView:(WKWebView *)view decidePolicyForNavigationResponse:(WKNavigationResponse *)response decisionHandler:(void (^)(WKNavigationResponsePolicy))handler {
    NSURLResponse *raw = response.response;
    id status = [raw isKindOfClass:NSHTTPURLResponse.class] ? @(((NSHTTPURLResponse *)raw).statusCode) : NSNull.null;
    report("native-load", @{ @"signal": @"decidePolicyForNavigationResponse", @"url": value(raw.URL.absoluteString),
        @"mainFrame": @(response.forMainFrame), @"httpStatus": status });
    [self.original webView:view decidePolicyForNavigationResponse:response decisionHandler:handler];
}
- (void)webView:(WKWebView *)view didStartProvisionalNavigation:(WKNavigation *)navigation {
    report("native-load", @{ @"signal": @"didStartProvisionalNavigation", @"url": value(view.URL.absoluteString) });
}
- (void)webView:(WKWebView *)view didReceiveServerRedirectForProvisionalNavigation:(WKNavigation *)navigation {
    report("native-load", @{ @"signal": @"didReceiveServerRedirectForProvisionalNavigation", @"url": value(view.URL.absoluteString) });
}
- (void)webView:(WKWebView *)view didCommitNavigation:(WKNavigation *)navigation {
    report("native-load", @{ @"signal": @"didCommitNavigation", @"url": value(view.URL.absoluteString) });
    [self.original webView:view didCommitNavigation:navigation];
}
- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)navigation {
    report("native-load", @{ @"signal": @"didFinishNavigation", @"url": value(view.URL.absoluteString) });
    [self.original webView:view didFinishNavigation:navigation];
}
- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    failed(@"didFailProvisionalNavigation", error);
}
- (void)webView:(WKWebView *)view didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    failed(@"didFailNavigation", error);
}
@end

void trial_attach(WKWebView *view) {
    TrialObserver *observer = [TrialObserver new];
    observer.view = view;
    observer.original = view.navigationDelegate;
    observer.originalUI = view.UIDelegate;
    objc_setAssociatedObject(view, &observerKey, observer, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    [view addObserver:observer forKeyPath:@"URL" options:0 context:&observerKey];
    view.navigationDelegate = observer;
    view.UIDelegate = observer;
}

void trial_fullscreen(WKWebView *view, int enabled) {
    view.configuration.preferences.elementFullscreenEnabled = enabled != 0;
}

void trial_preview(WKWebView *view) {
    view.allowsLinkPreview = YES;
    report("link-preview-setting", @{ @"enabled": @(view.allowsLinkPreview) });
}
