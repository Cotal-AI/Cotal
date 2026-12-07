#import <WebKit/WebKit.h>
#import <Security/Security.h>
#import <AppKit/AppKit.h>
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

int trial_content_origin(NSWindow *window, double *x, double *y) {
    NSView *view = window.contentView;
    NSScreen *screen = NSScreen.screens.firstObject;
    if (!view || !screen) return 0;
    NSRect content = [window convertRectToScreen:[view convertRect:view.bounds toView:nil]];
    *x = NSMinX(content);
    *y = NSMaxY(screen.frame) - NSMaxY(content);
    return 1;
}

static NSArray *menuEntries(NSMenu *menu) {
    NSMutableArray *entries = [NSMutableArray array];
    for (NSMenuItem *item in menu.itemArray) {
        [entries addObject:@{ @"label": item.title, @"name": value(item.identifier),
            @"separator": @(item.separatorItem), @"enabled": @(item.enabled),
            @"children": item.submenu ? menuEntries(item.submenu) : @[] }];
    }
    return entries;
}

@interface TrialObserver : NSObject <WKNavigationDelegate, WKUIDelegate>
@property(nonatomic, weak) id<WKNavigationDelegate> original;
@property(nonatomic, weak) id<WKUIDelegate> originalUI;
@property(nonatomic, weak) WKWebView *view;
@end

@implementation TrialObserver
- (BOOL)respondsToSelector:(SEL)selector {
    if (selector == @selector(webView:didReceiveAuthenticationChallenge:completionHandler:) &&
        !NSProcessInfo.processInfo.environment[@"TRIAL_TLS_ORIGIN"]) {
        return [self.original respondsToSelector:selector];
    }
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
    report("native-commit", @{ @"signal": @"didCommitNavigation", @"url": value(view.URL.absoluteString) });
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
- (void)webView:(WKWebView *)view didReceiveAuthenticationChallenge:(NSURLAuthenticationChallenge *)challenge completionHandler:(void (^)(NSURLSessionAuthChallengeDisposition, NSURLCredential *))handler {
    NSDictionary *env = NSProcessInfo.processInfo.environment;
    NSURL *origin = [NSURL URLWithString:env[@"TRIAL_TLS_ORIGIN"] ?: @""];
    NSURLProtectionSpace *space = challenge.protectionSpace;
    if (env[@"TRIAL_CLIENT_CERT"] && [space.authenticationMethod isEqualToString:NSURLAuthenticationMethodClientCertificate]) {
        report("client-certificate", @{ @"signal": @"clientCertificateChallenge", @"cancelled": @YES });
        handler(NSURLSessionAuthChallengeCancelAuthenticationChallenge, nil);
        return;
    }
    if (origin.host && [space.authenticationMethod isEqualToString:NSURLAuthenticationMethodServerTrust] &&
        [space.host isEqualToString:origin.host] && space.port == origin.port.integerValue) {
        SecTrustRef trust = space.serverTrust;
        NSArray *chain = trust ? CFBridgingRelease(SecTrustCopyCertificateChain(trust)) : nil;
        NSData *actual = chain.firstObject ? CFBridgingRelease(SecCertificateCopyData((__bridge SecCertificateRef)chain.firstObject)) : nil;
        NSData *expected = [NSData dataWithContentsOfFile:env[@"TRIAL_TLS_DER"] ?: @""];
        BOOL matched = actual && [actual isEqualToData:expected];
        report("tls-trust", @{ @"matched": @(matched) });
        handler(matched ? NSURLSessionAuthChallengeUseCredential : NSURLSessionAuthChallengeCancelAuthenticationChallenge,
                matched ? [NSURLCredential credentialForTrust:trust] : nil);
    } else if ([self.original respondsToSelector:_cmd]) {
        [self.original webView:view didReceiveAuthenticationChallenge:challenge completionHandler:handler];
    } else {
        handler(NSURLSessionAuthChallengePerformDefaultHandling, nil);
    }
}
@end

void trial_attach(WKWebView *view) {
    TrialObserver *observer = [TrialObserver new];
    observer.view = view;
    observer.original = view.navigationDelegate;
    observer.originalUI = view.UIDelegate;
    objc_setAssociatedObject(view, &observerKey, observer, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    [view addObserver:observer forKeyPath:@"URL" options:0 context:&observerKey];
    report("source-hook", @{ @"signal": @"URL KVO" });
    view.navigationDelegate = observer;
    view.UIDelegate = observer;
    if (NSProcessInfo.processInfo.environment[@"TRIAL_MENU"]) {
        [NSNotificationCenter.defaultCenter addObserverForName:NSMenuDidBeginTrackingNotification object:nil queue:nil
            usingBlock:^(NSNotification *notification) {
                if ([notification.object isKindOfClass:NSMenu.class] && notification.object != NSApp.mainMenu) {
                    NSData *data = [NSJSONSerialization dataWithJSONObject:menuEntries(notification.object) options:0 error:NULL];
                    NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
                    if (json) trial_emit("context-menu", json.UTF8String);
                }
            }];
    }
}

void trial_fullscreen(WKWebView *view, int enabled) {
    view.configuration.preferences.elementFullscreenEnabled = enabled != 0;
}

void trial_preview(WKWebView *view) {
    view.allowsLinkPreview = YES;
    report("link-preview-setting", @{ @"enabled": @(view.allowsLinkPreview) });
}

void *trial_configuration(const unsigned char *store) {
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    if (@available(macOS 14.0, *)) {
        NSUUID *identifier = [[NSUUID alloc] initWithUUIDBytes:store];
        config.websiteDataStore = [WKWebsiteDataStore dataStoreForIdentifier:identifier];
    } else {
        config.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
    }
    return (__bridge_retained void *)config;
}

void trial_append_user_agent(WKWebView *view) {
    [view evaluateJavaScript:@"navigator.userAgent" completionHandler:^(id agent, NSError *error) {
        BOOL ok = !error && [agent isKindOfClass:NSString.class];
        if (ok) view.customUserAgent = [agent stringByAppendingString:@" FixtureProbe/1"];
        report("ua-ready", @{ @"ok": @(ok) });
    }];
}
