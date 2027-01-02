//! Which addresses the window for Cotal Cloud loads, which ones the person's browser gets instead, and what its page says about the
//! sign-in. No part of this needs a window, so the tests read all of it.
use crate::DesktopRequest;
use std::time::{Duration, Instant};
use tokio::sync::watch;
use url::Url;

const HOST: &str = "cotal.cloud";
/// The other sites that Cotal Cloud's own pages show inside a page: its check that a person signs up, and the browser an agent works in.
/// One that became the page itself is not Cotal Cloud's, and the window closes.
const INSIDE: [&str; 2] = ["challenges.cloudflare.com", "live.browser-use.com"];
const SIGN_IN: &str = "/api/auth/handoff";
/// Where Cotal Cloud's sign-in code for this window is spent. The code stands behind the `#`, so it is part of no request.
pub(crate) fn sign_in(code: &str) -> String { format!("https://{HOST}{SIGN_IN}#{code}") }

/// A code as Cotal Cloud makes it. Nothing else gets into an address.
pub(crate) fn is_code(code: &str) -> bool { code.len() == 43 && code.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_') }

pub(crate) fn home() -> Url { Url::parse(&format!("https://{HOST}/")).expect("the first page's address") }

fn plain_https(url: &Url) -> bool { url.scheme() == "https" && url.username().is_empty() && url.password().is_none() && url.host_str().is_some() }
fn ours(url: &Url) -> bool { plain_https(url) && url.host_str() == Some(HOST) && url.port().is_none() }

/// What happens to an address that the window is sent to.
#[derive(Debug, PartialEq)]
pub(crate) enum Go { Here, Browser, File, Nowhere }

/// macOS and Linux ask this for the page and for what stands inside it, and don't say which. Windows asks only for the page.
pub(crate) fn go(url: &Url) -> Go {
    if ours(url) || matches!(url.as_str(), "about:blank" | "about:srcdoc") { return Go::Here; }
    if plain_https(url) && url.port().is_none() && url.host_str().is_some_and(|host| INSIDE.contains(&host)) { return Go::Here; }
    // Cotal Cloud lets nothing of this kind stand inside a page, so it is a file that the page made to be saved.
    if url.scheme() == "blob" && Url::parse(url.path()).is_ok_and(|made| ours(&made)) { return Go::File; }
    if for_the_browser(url) { Go::Browser } else { Go::Nowhere }
}

/// A link that wants a window of its own, or another site, belongs in the person's browser.
pub(crate) fn for_the_browser(url: &Url) -> bool { plain_https(url) && url.as_str().len() <= 4096 }

/// What the window's page is, by its address.
#[derive(Debug, PartialEq)]
pub(crate) enum Page { Blank, SigningIn, Refused, SignedOut, Cloud, Foreign }

pub(crate) fn page(url: &Url) -> Page {
    if url.as_str() == "about:blank" { return Page::Blank; }
    if !ours(url) { return Page::Foreign; }
    match url.path() {
        SIGN_IN => Page::SigningIn,
        "/api/auth/handoff/refused" => Page::Refused,
        "/api/auth/handoff/ended" | "/signin" => Page::SignedOut,
        _ => Page::Cloud,
    }
}

/// Whether somebody else may be signed in to Cotal Cloud here after this request, or nobody. A person who was asked to approve a sign-in may be
/// signed in, also when the request failed later. Adding a space asks for that too while nobody is signed in.
pub(crate) fn changes_account(request: &DesktopRequest, succeeded: bool, asked: bool) -> bool {
    let (idp, changes) = match request {
        DesktopRequest::Logout { idp, .. } => (idp, succeeded),
        DesktopRequest::Login { idp } => (idp, succeeded || asked),
        DesktopRequest::Setup { idp, .. } => (idp, asked),
        _ => return false,
    };
    changes && Url::parse(idp).is_ok_and(|idp| page(&idp) == Page::Cloud)
}

/// The requests that run now and may change who is signed in to Cotal Cloud here.
pub(crate) struct Changes(watch::Sender<usize>);
/// One of them. It is over when this is dropped, so an answer, an error, a time limit and Cancel all end it.
pub(crate) struct Change(watch::Sender<usize>);

impl Default for Changes { fn default() -> Self { Self(watch::Sender::new(0)) } }
impl Changes {
    pub(crate) fn begin(&self) -> Change { self.0.send_modify(|running| *running += 1); Change(self.0.clone()) }
    /// Waits until none of them runs, and answers whether one did.
    pub(crate) async fn over(&self) -> bool {
        let (mut running, mut waited) = (self.0.subscribe(), false);
        let _ = running.wait_for(|running| { waited |= *running > 0; *running == 0 }).await;
        waited
    }
}
impl Drop for Change { fn drop(&mut self) { self.0.send_modify(|running| *running -= 1); } }

/// The page the person was on when their sign-in ended, which Cotal Cloud names itself. Anything but one of its pages is none.
pub(crate) fn before(ended: &Url) -> Option<Url> {
    let (_, next) = ended.query_pairs().find(|(key, _)| key == "next")?;
    if !next.starts_with('/') || next.starts_with("//") || next.contains('\\') { return None; }
    Url::parse(&format!("https://{HOST}{next}")).ok().filter(|url| page(url) == Page::Cloud)
}

/// What the window does next.
#[derive(Debug, PartialEq)]
pub(crate) enum Next { Stay, GoTo(Url), Show, SignInAgain(Url), Leave(Why) }
/// Why the window closes by itself.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Why { Refused, SignedOut, Foreign }

/// The way of one window from its sign-in to the page the person asked for, by what its page says about itself.
pub(crate) enum Visit {
    /// It has no page yet, or the one it has said that the sign-in ended, and the next code is on its way.
    Waiting,
    /// A code is being spent. That leads to Cotal Cloud's first page, and from there the window goes on to the page that was asked for.
    Entering { wanted: Url, sent: bool, there: bool },
    There,
}

impl Visit {
    pub(crate) fn enter(wanted: Url) -> Self { Self::Entering { wanted, sent: false, there: false } }

    /// A page took the place of the one before, at the address where every redirect ended.
    pub(crate) fn arrived(&mut self, at: &Url) -> Next {
        let page = page(at);
        if page == Page::Foreign { return Next::Leave(Why::Foreign); }
        match self {
            Self::Waiting => Next::Stay,
            Self::Entering { wanted, sent, there } => match page {
                Page::Refused => Next::Leave(Why::Refused),
                Page::SignedOut => Next::Leave(Why::SignedOut),
                Page::Cloud if !*sent && at != wanted => { *sent = true; Next::GoTo(wanted.clone()) }
                Page::Cloud => { *there = true; Next::Stay }
                _ => Next::Stay,
            },
            Self::There => match page {
                Page::Refused | Page::SignedOut => { *self = Self::Waiting; Next::SignInAgain(before(at).unwrap_or_else(home)) }
                _ => Next::Stay,
            },
        }
    }

    /// The page is complete.
    pub(crate) fn loaded(&mut self) -> Next {
        if !matches!(self, Self::Entering { there: true, .. }) { return Next::Stay; }
        *self = Self::There;
        Next::Show
    }
}

/// At most `count` times in `within`. What comes sooner doesn't happen, and is not made up for later.
pub(crate) struct Pace { count: usize, within: Duration, times: Vec<Instant> }
impl Pace {
    /// One page or link a second for the person's browser.
    pub(crate) fn browser() -> Self { Self { count: 1, within: Duration::from_secs(1), times: Vec::new() } }
    /// The window signs in again by itself twice a minute.
    pub(crate) fn sign_in() -> Self { Self { count: 2, within: Duration::from_secs(60), times: Vec::new() } }
    pub(crate) fn admit(&mut self, now: Instant) -> bool {
        self.times.retain(|time| now.saturating_duration_since(*time) < self.within);
        let admitted = self.times.len() < self.count;
        if admitted { self.times.push(now); }
        admitted
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> Url { Url::parse(text).unwrap() }

    #[test]
    fn only_cotal_clouds_own_pages_load_as_the_page() {
        for ours in ["https://cotal.cloud/", "https://cotal.cloud/machines?space=s1", "https://cotal.cloud:443/spaces/a#b"] {
            assert_eq!((go(&url(ours)), page(&url(ours))), (Go::Here, Page::Cloud), "{ours}");
        }
        for (other, goes) in [
            ("https://example.com/", Go::Browser), ("https://cotal.cloud.example.com/", Go::Browser), ("https://sub.cotal.cloud/", Go::Browser),
            ("https://cotal.cloud:8443/", Go::Browser), ("https://user@cotal.cloud/", Go::Nowhere), ("https://user:word@example.com/", Go::Nowhere),
            ("http://cotal.cloud/", Go::Nowhere), ("http://127.0.0.1:4000/", Go::Nowhere), ("cotal://connect", Go::Nowhere), ("mailto:a@example.com", Go::Nowhere),
            ("file:///etc/hosts", Go::Nowhere), ("data:text/html,x", Go::Nowhere), ("javascript:alert(1)", Go::Nowhere), ("about:config", Go::Nowhere),
            ("blob:https://cotal.cloud/0", Go::File), ("blob:https://example.com/0", Go::Nowhere), ("blob:null/0", Go::Nowhere), ("tauri://localhost/", Go::Nowhere), ("http://tauri.localhost/", Go::Nowhere), ("http://ipc.localhost/", Go::Nowhere),
        ] {
            assert_eq!((go(&url(other)), page(&url(other))), (goes, Page::Foreign), "{other}");
        }
    }

    #[test]
    fn what_cotal_cloud_shows_inside_its_pages_loads_there_and_is_never_the_page() {
        for inside in ["https://challenges.cloudflare.com/turnstile", "https://live.browser-use.com/session"] {
            assert_eq!((go(&url(inside)), page(&url(inside))), (Go::Here, Page::Foreign), "{inside}");
        }
        assert_eq!(go(&url("https://live.browser-use.com:8443/")), Go::Browser);
        assert_eq!((go(&url("about:srcdoc")), go(&url("about:blank")), page(&url("about:blank"))), (Go::Here, Go::Here, Page::Blank));
    }

    #[test]
    fn a_very_long_address_stays_out_of_the_browser() {
        let long = |length: usize| url(&format!("https://example.com/{}", "a".repeat(length - "https://example.com/".len())));
        assert!(for_the_browser(&long(4096)) && !for_the_browser(&long(4097)));
    }

    #[test]
    fn the_address_says_how_the_sign_in_stands() {
        for (path, is) in [
            ("/api/auth/handoff", Page::SigningIn), ("/api/auth/handoff/refused", Page::Refused), ("/api/auth/handoff/ended?next=%2Fmachines", Page::SignedOut),
            ("/signin?next=%2F", Page::SignedOut), ("/signin-help", Page::Cloud), ("/", Page::Cloud),
        ] {
            assert_eq!(page(&url(&format!("https://cotal.cloud{path}"))), is, "{path}");
        }
    }

    #[test]
    fn the_person_comes_back_only_to_one_of_its_pages() {
        let back = |query: &str| before(&url(&format!("https://cotal.cloud/api/auth/handoff/ended{query}"))).map(String::from);
        assert_eq!(back("?next=%2Fmachines%3Fspace%3Ds1").as_deref(), Some("https://cotal.cloud/machines?space=s1"));
        for none in ["", "?next=", "?next=machines", "?next=%2F%2Fexample.com", "?next=%2F%5Cexample.com", "?next=https%3A%2F%2Fexample.com", "?next=%40example.com", "?next=%2Fsignin", "?next=%2Fapi%2Fauth%2Fhandoff", "?next=%2Fapi%2Fauth%2Fhandoff%2Fended"] {
            assert_eq!(back(none), None, "{none}");
        }
    }

    #[test]
    fn a_visit_shows_the_page_that_was_asked_for_and_nothing_before_it() {
        let (wanted, code) = (url("https://cotal.cloud/machines?space=s1"), url(&sign_in(&"a".repeat(43))));
        let mut visit = Visit::enter(wanted.clone());
        assert_eq!([visit.arrived(&url("about:blank")), visit.loaded(), visit.arrived(&code), visit.loaded()], [Next::Stay, Next::Stay, Next::Stay, Next::Stay]);
        assert_eq!(visit.arrived(&home()), Next::GoTo(wanted.clone()));
        assert_eq!(visit.loaded(), Next::Stay, "the page on the way is not the one");
        assert_eq!((visit.arrived(&wanted), visit.loaded()), (Next::Stay, Next::Show));
        assert_eq!((visit.arrived(&home()), visit.loaded()), (Next::Stay, Next::Stay), "it is shown once");

        let mut first = Visit::enter(home());
        assert_eq!((first.arrived(&home()), first.loaded()), (Next::Stay, Next::Show), "the first page is the one that was asked for");
        let mut moved = Visit::enter(wanted);
        assert_eq!(moved.arrived(&home()), Next::GoTo(url("https://cotal.cloud/machines?space=s1")));
        assert_eq!((moved.arrived(&url("https://cotal.cloud/computers")), moved.loaded()), (Next::Stay, Next::Show), "Cotal Cloud sent it on to another of its pages");
    }

    #[test]
    fn a_visit_that_is_refused_ends_and_one_whose_sign_in_ends_later_signs_in_again() {
        let (refused, ended) = (url("https://cotal.cloud/api/auth/handoff/refused"), url("https://cotal.cloud/api/auth/handoff/ended?next=%2Fspaces%2Fa"));
        for (at, why) in [(&refused, Why::Refused), (&ended, Why::SignedOut), (&url("https://cotal.cloud/signin"), Why::SignedOut), (&url("https://live.browser-use.com/"), Why::Foreign)] {
            assert_eq!(Visit::enter(home()).arrived(at), Next::Leave(why), "{at}");
        }
        let mut visit = Visit::There;
        assert_eq!(visit.arrived(&url("https://cotal.cloud/machines")), Next::Stay);
        assert_eq!(visit.arrived(&ended), Next::SignInAgain(url("https://cotal.cloud/spaces/a")));
        assert_eq!((visit.loaded(), visit.arrived(&ended)), (Next::Stay, Next::Stay), "the next code is on its way");
        visit = Visit::There;
        assert_eq!(visit.arrived(&url("https://cotal.cloud/signin")), Next::SignInAgain(home()));
        for mut visit in [Visit::There, Visit::Waiting] { assert_eq!(visit.arrived(&url("https://challenges.cloudflare.com/")), Next::Leave(Why::Foreign)); }
    }

    #[test]
    fn a_sign_in_or_out_at_cotal_cloud_ends_the_visit_and_nothing_else_does() {
        let after = |request: &str| {
            let request: DesktopRequest = serde_json::from_str(request).unwrap();
            [(true, false), (true, true), (false, true), (false, false)].map(|(succeeded, asked)| changes_account(&request, succeeded, asked))
        };
        assert_eq!(after(r#"{"op":"logout","idp":"https://cotal.cloud/api/auth"}"#), [true, true, false, false]);
        assert_eq!(after(r#"{"op":"login","idp":"https://cotal.cloud/api/auth"}"#), [true, true, true, false]);
        assert_eq!(after(r#"{"op":"setup","space":"acme","idp":"https://cotal.cloud/api/auth"}"#), [false, true, true, false], "most spaces are added without a sign-in");
        for other in [
            r#"{"op":"logout","idp":"https://example.com/api/auth"}"#, r#"{"op":"login","idp":"http://127.0.0.1:4780"}"#,
            r#"{"op":"setup","space":"acme","idp":"https://cotal.cloud.example.com/api/auth"}"#, r#"{"op":"logout-review","idp":"https://cotal.cloud/api/auth"}"#, r#"{"op":"spaces"}"#,
        ] { assert_eq!(after(other), [false; 4], "{other}"); }
    }

    #[test]
    fn a_window_waits_for_every_sign_in_and_sign_out_that_runs_however_each_ends() {
        use std::{future::pending, pin::pin};
        use tokio::time::timeout;
        let long = Duration::from_secs(3600);
        tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build().unwrap().block_on(async {
            let changes = Changes::default();
            assert_eq!(timeout(long, changes.over()).await, Ok(false), "nothing runs");
            let (first, second) = (changes.begin(), changes.begin());
            {
                let mut over = pin!(changes.over());
                assert!(timeout(long, &mut over).await.is_err());
                drop(first);
                assert!(timeout(long, &mut over).await.is_err(), "the other one still runs");
                drop(second);
                assert_eq!(timeout(long, over).await, Ok(true));
            }
            let given_up = async { let _change = changes.begin(); pending::<()>().await };
            assert!(timeout(Duration::from_secs(1), given_up).await.is_err());
            assert_eq!(timeout(long, changes.over()).await, Ok(false), "one that nobody waits for any more is over too");
        });
    }

    #[test]
    fn nothing_but_a_code_gets_into_the_address() {
        let code = "A-_9".repeat(10) + "abc";
        assert!(is_code(&code));
        assert_eq!(sign_in(&code), format!("https://cotal.cloud/api/auth/handoff#{code}"));
        assert_eq!(page(&url(&sign_in(&code))), Page::SigningIn);
        for other in ["".to_string(), code[1..].to_string(), format!("{code}a"), format!("{}#", &code[1..]), format!("{}é", &code[2..]), format!("{} ", &code[1..])] {
            assert!(!is_code(&other), "{other}");
        }
    }

    #[test]
    fn the_browser_gets_one_address_a_second_and_the_window_signs_in_again_twice_a_minute() {
        let start = Instant::now();
        let at = |ms: u64| start + Duration::from_millis(ms);
        let mut browser = Pace::browser();
        assert_eq!([0, 1, 999, 1000, 1999, 2000].map(|ms| browser.admit(at(ms))), [true, false, false, true, false, true]);
        let mut sign_in = Pace::sign_in();
        assert_eq!([0, 30_000, 59_999, 60_000, 89_999, 90_000].map(|ms| sign_in.admit(at(ms))), [true, true, false, true, false, true]);
    }
}
