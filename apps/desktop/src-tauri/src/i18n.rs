//! The words the desktop shell shows by itself (menus, window titles and errors), in English, or in
//! Korean when the operating system's preferred languages put Korean before English. Like the Web
//! app, the first preferred language Stoa speaks decides, else English; it is read once per launch.
use std::sync::LazyLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Language {
    En,
    Ko,
}

static LANGUAGE: LazyLock<Language> = LazyLock::new(|| resolve(sys_locale::get_locales()));

/// The first of `preferred` (BCP 47 tags such as `ko-KR`) that Stoa speaks, else English.
fn resolve(preferred: impl IntoIterator<Item = String>) -> Language {
    preferred
        .into_iter()
        .find_map(|tag| {
            let primary = tag.trim().split(['-', '_']).next()?.to_ascii_lowercase();
            match primary.as_str() {
                "en" => Some(Language::En),
                "ko" => Some(Language::Ko),
                _ => None,
            }
        })
        .unwrap_or(Language::En)
}

macro_rules! texts {
    ($($name:ident => $en:literal, $ko:literal;)*) => {
        /// A phrase the shell shows, by meaning.
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        #[cfg_attr(
            not(test),
            expect(dead_code, reason = "macOS shows the menu bar, Windows its own browser errors")
        )]
        pub(crate) enum Phrase {
            $($name,)*
        }

        impl Phrase {
            #[cfg(test)]
            const ALL: &[Phrase] = &[$(Phrase::$name,)*];

            fn of(self, language: Language) -> &'static str {
                let [en, ko] = match self {
                    $(Phrase::$name => [$en, $ko],)*
                };
                match language {
                    Language::En => en,
                    Language::Ko => ko,
                }
            }
        }
    };
}

texts! {
    // The macOS menu bar.
    MenuAbout => "About Stoa", "Stoa에 관하여";
    MenuSettings => "Settings…", "설정…";
    MenuServices => "Services", "서비스";
    MenuHide => "Hide Stoa", "Stoa 가리기";
    MenuHideOthers => "Hide Others", "기타 가리기";
    MenuShowAll => "Show All", "모두 보기";
    MenuQuit => "Quit Stoa", "Stoa 종료";
    MenuFile => "File", "파일";
    MenuNewWorkspace => "New Workspace", "새 워크스페이스";
    MenuNewTab => "New Terminal Tab", "새 터미널 탭";
    MenuReopenClosed => "Reopen closed item", "닫은 항목 다시 열기";
    MenuSplitHorizontal => "Split left and right", "좌우 분할";
    MenuSplitVertical => "Split top and bottom", "상하 분할";
    MenuClosePane => "Close Pane", "패널 닫기";
    MenuCloseWindow => "Close window", "윈도우 닫기";
    MenuEdit => "Edit", "편집";
    MenuUndo => "Undo", "실행 취소";
    MenuRedo => "Redo", "실행 복귀";
    MenuCut => "Cut", "오려두기";
    MenuCopy => "Copy", "복사하기";
    MenuPaste => "Paste", "붙여넣기";
    MenuSelectAll => "Select All", "전체 선택";
    MenuView => "View", "보기";
    MenuPreviousTab => "Show previous Tab", "이전 탭 보기";
    MenuNextTab => "Show next Tab", "다음 탭 보기";
    MenuFullScreen => "Enter Full Screen", "전체 화면 시작";
    MenuWindow => "Window", "윈도우";
    MenuMinimize => "Minimize", "최소화";
    MenuZoom => "Zoom", "확대/축소";
    MenuBringAllToFront => "Bring All to Front", "모두 앞으로 가져오기";
    MenuHelp => "Help", "도움말";

    // The Host picker window.
    SwitchHost => "Switch Host", "Host 전환";

    // Browser Panes.
    PopupNeedsExternalBrowser =>
        "Use an external browser to open this page's pop-ups.",
        "이 페이지의 팝업을 열려면 외부 브라우저를 사용해 주세요.";
    PageLoadFailed => "Couldn't load the page.", "페이지를 불러오지 못했습니다.";
    InvalidWebAddress => "Enter a valid web address.", "올바른 웹 주소를 입력해 주세요.";
    AddressNotDirect =>
        "This address can't be opened directly in a browser Pane.",
        "이 주소를 브라우저 패널에서 직접 열 수 없습니다.";
    AddressBlocked =>
        "This address can't be opened in a browser Pane.",
        "이 주소를 브라우저 패널에서 열 수 없습니다.";
    BrowserProfileUnavailable =>
        "Couldn't find the browser profile location",
        "브라우저 프로필 위치를 찾을 수 없습니다";
    BrowserOpenFailed => "Couldn't open the native browser", "네이티브 브라우저를 열 수 없습니다";
    BrowserSetupFailed =>
        "Couldn't set up the browser's permissions and keyboard",
        "브라우저 권한과 키보드를 설정할 수 없습니다";
    BrowserCornersFailed =>
        "Couldn't round the browser's corners",
        "브라우저 모서리를 맞출 수 없습니다";
    BrowserActionFailed => "The browser action failed", "브라우저 동작에 실패했습니다";
    HtmlPreviewTooLarge =>
        "The HTML preview is over the size limit.",
        "HTML 미리보기 크기 제한을 초과했습니다.";
    BrowserPaneOpening => "The browser Pane is still opening.", "브라우저 패널이 아직 열리는 중입니다.";
    TooManyBrowserPanes => "Too many browser Panes are open.", "열려 있는 브라우저 패널이 너무 많습니다.";
    BrowserPaneClosed => "The browser Pane was closed.", "브라우저 패널이 닫혔습니다.";
    BrowserWindowClosed => "The browser window was closed.", "브라우저 창이 닫혔습니다.";

    // Opening the Host's files.
    HomeNotFound => "Couldn't find the home folder.", "홈 디렉터리를 찾을 수 없습니다.";
    FileLocationUnknown => "The file's location is unknown.", "파일 위치를 알 수 없습니다.";
    NetworkFile =>
        "Files in network locations can't be opened.",
        "네트워크 위치의 파일은 열 수 없습니다.";
    FileNotFound => "Couldn't find the file.", "파일을 찾을 수 없습니다.";
    HostSettingsUnreadable =>
        "Couldn't read this computer's Host settings.",
        "이 컴퓨터의 Host 설정을 읽지 못했습니다.";
    FilesOnlyFromLocalServer =>
        "Files open only from the Server this computer's Host is connected to.",
        "이 컴퓨터의 Host가 붙은 Server에서만 파일을 열 수 있습니다.";
    NoAppForFile => "No app can open this file.", "이 파일을 열 수 있는 앱이 없습니다.";
    RevealFailed => "Couldn't show the file in Finder.", "Finder에서 보여 주지 못했습니다.";
    UnsupportedMediaFile =>
        "This file format isn't supported for direct playback.",
        "직접 재생을 지원하지 않는 파일 형식입니다.";

    // Registered Servers.
    TooManyServers =>
        "Can't add more Servers. Remove one you don't use first.",
        "더 등록할 수 없습니다. 쓰지 않는 Server를 먼저 지우세요.";
    UnknownServer => "This Server isn't registered.", "등록하지 않은 Server입니다.";
    InvalidServerAddress => "The Server address isn't valid.", "Server 주소가 올바르지 않습니다.";
    HttpsOnly => "Only https addresses can be used.", "https 주소만 쓸 수 있습니다.";
    ServerAddressOnly => "Enter only the Server address.", "Server 주소만 넣어 주세요.";
    EnterInvitation =>
        "Enter an invitation link or a Server address.",
        "초대 링크나 Server 주소를 넣어 주세요.";
    InvalidInvitation => "The invitation link isn't valid.", "초대 링크가 올바르지 않습니다.";
}

impl Phrase {
    /// This phrase in this launch's language.
    pub(crate) fn text(self) -> &'static str {
        self.of(*LANGUAGE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_preferred_language_stoa_speaks_decides() {
        let tags = |tags: &[&str]| tags.iter().map(|tag| (*tag).to_owned()).collect::<Vec<_>>();
        assert_eq!(resolve(tags(&["ko-KR", "en-US"])), Language::Ko);
        assert_eq!(resolve(tags(&["ja-JP", "ko_KR"])), Language::Ko);
        assert_eq!(resolve(tags(&["en-GB", "ko-KR"])), Language::En);
        assert_eq!(resolve(tags(&["ja-JP"])), Language::En);
        assert_eq!(resolve(tags(&[])), Language::En);
    }

    #[test]
    fn english_has_no_hangul_and_korean_has_every_phrase() {
        let hangul = |text: &str| text.chars().any(|c| ('가'..='힣').contains(&c));
        for phrase in Phrase::ALL {
            let (en, ko) = (phrase.of(Language::En), phrase.of(Language::Ko));
            assert!(!en.is_empty() && !hangul(en), "{phrase:?}");
            assert!(!ko.is_empty(), "{phrase:?}");
        }
    }
}
