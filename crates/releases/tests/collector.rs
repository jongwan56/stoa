//! The release collector against an in-memory GitHub.

use serde_json::{Value, json};
use std::{fs, path::PathBuf};
use stoa_releases::{testing::Releases, *};

const REPOSITORY: &str = "owner/public";
/// Another repository the collector may read besides `REPOSITORY`.
const OTHER: &str = "owner/other";
/// The default: the stable releases of one repository.
fn public() -> Vec<ReleaseSource> {
    vec![ReleaseSource::stable(REPOSITORY)]
}
/// Both repositories, `REPOSITORY` first.
fn both() -> Vec<ReleaseSource> {
    vec![
        ReleaseSource::stable(REPOSITORY),
        ReleaseSource::stable(OTHER),
    ]
}
fn listed(releases: Value) -> Vec<(ReleaseSource, Vec<Value>)> {
    vec![(
        ReleaseSource::stable(REPOSITORY),
        releases.as_array().unwrap().clone(),
    )]
}

#[tokio::test]
async fn failed_release_lookup() {
    let dir = std::env::temp_dir().join(format!("stoa-lookup-{}", uuid::Uuid::now_v7()));
    sync(&Releases::new(), &public(), &dir).await.unwrap_err();
    let data: Value = read_json(&dir.join("daemon.json")).unwrap();
    assert!(data["version"].is_null());
    let data: Value = read_json(&dir.join("android.json")).unwrap();
    assert!(data["version"].is_null());
    fs::remove_dir_all(&dir).unwrap();
}
#[test]
fn only_published_complete_daemon_releases_count() {
    let assets = |version: &str| {
        [
            "macos-arm64",
            "macos-x64",
            "linux-arm64",
            "linux-x64",
            "windows-x64",
        ]
        .into_iter()
        .flat_map(|platform| {
            let archive = format!("stoa-daemon-{version}-{platform}.tar.gz");
            [
                format!("{archive}.sha256"),
                archive,
                format!("{platform}.json"),
                format!("{platform}.json.sig"),
            ]
        })
        .map(|name| json!({"name":name}))
        .collect::<Vec<_>>()
    };
    let mut incomplete = assets("3.0.0");
    incomplete.pop();
    let pages = json!([
        {"tag_name":"daemon-v0.9.0","draft":false,"prerelease":false,"assets":assets("0.9.0")},
        {"tag_name":"daemon-v0.10.0","draft":false,"prerelease":false,"assets":assets("0.10.0")},
        {"tag_name":"server-v99.0.0","draft":false,"prerelease":false,"assets":assets("99.0.0")},
        {"tag_name":"daemon-v2.0.0","draft":true,"prerelease":false,"assets":assets("2.0.0")},
        {"tag_name":"daemon-v3.0.0","draft":false,"prerelease":false,"assets":incomplete},
        {"tag_name":"daemon-v4.0.0","draft":false,"prerelease":false,"assets":[
            {"name":"manifest.json"},{"name":"manifest.json.sig"},{"name":"stoa-source.tar.gz"}
        ]}
    ]);
    // 3.0.0 lacks only the Windows manifest's signature.
    assert_eq!(
        latest_download(&listed(pages.clone()), "daemon", "windows-x64").as_deref(),
        Some("0.10.0")
    );
    assert_eq!(
        latest_download(&listed(pages.clone()), "daemon", "linux-x64").as_deref(),
        Some("3.0.0")
    );
}
#[test]
fn only_published_android_releases_with_their_apk_count() {
    let apk = |version: &str| {
        json!([{"name":format!("stoa-android-{version}.apk")},
            {"name":format!("stoa-android-{version}.apk.sha256")}])
    };
    let pages = json!([
        {"tag_name":"android-v0.2.13","draft":false,"prerelease":false,"assets":apk("0.2.13")},
        {"tag_name":"android-v0.2.14","draft":false,"prerelease":false,"assets":[]},
        {"tag_name":"android-v0.3.0","draft":false,"prerelease":true,"assets":apk("0.3.0")},
        {"tag_name":"android-v0.2.12","draft":false,"prerelease":false,"assets":apk("0.2.12")},
        {"tag_name":"daemon-v9.0.0","draft":false,"prerelease":false,"assets":apk("9.0.0")}
    ]);
    assert_eq!(
        latest_download(&listed(pages.clone()), "android", "android").as_deref(),
        Some("0.2.13")
    );
}

#[tokio::test]
async fn a_file_cached_from_one_repository_never_stands_in_for_anothers_release() {
    let dir = std::env::temp_dir().join(format!("stoa-tie-{}", uuid::Uuid::now_v7()));
    let github = Releases::new();
    let apk = "stoa-android-0.2.46.apk";
    let exe = "stoa-desktop-0.2.89-windows-x64.exe";
    // The other repository's releases, collected while it was the only source.
    github.publish(OTHER, "android-v0.2.46", false, &[(apk, "other apk", None)]);
    github.publish(OTHER, "desktop-v0.2.89", false, &[(exe, "other exe", None)]);
    github.attach(
        OTHER,
        "desktop-v0.2.89",
        &format!("{exe}.sig"),
        "b3RoZXI=\n",
    );
    github.set(REPOSITORY, Some(vec![]));
    sync(&github, &[ReleaseSource::stable(OTHER)], &dir)
        .await
        .unwrap();
    let entry = |product: &str| {
        let listed: Value = read_json(&dir.join("downloads.json")).unwrap();
        listed["downloads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["product"] == product)
            .cloned()
            .unwrap()
    };
    assert_eq!(entry("android")["repository"], OTHER);
    assert_eq!(entry("desktop")["update"]["signature"], "b3RoZXI=");

    // The first repository releases the same versions. It wins the tie, and its own files replace
    // the cached ones.
    github.publish(
        REPOSITORY,
        "android-v0.2.46",
        false,
        &[(apk, "public apk", None)],
    );
    github.publish(
        REPOSITORY,
        "desktop-v0.2.89",
        false,
        &[(exe, "public exe", None)],
    );
    github.attach(
        REPOSITORY,
        "desktop-v0.2.89",
        &format!("{exe}.sig"),
        "cHVibGlj\n",
    );
    github.downloaded_from.lock().unwrap().clear();
    sync(&github, &both(), &dir).await.unwrap();
    assert_eq!(
        fs::read(dir.join("downloads").join(apk)).unwrap(),
        b"public apk"
    );
    assert_eq!(
        fs::read(dir.join("downloads").join(exe)).unwrap(),
        b"public exe"
    );
    assert_eq!(entry("android")["repository"], REPOSITORY);
    let desktop = entry("desktop");
    assert_eq!(desktop["repository"], REPOSITORY);
    assert_eq!(desktop["update"]["signature"], "cHVibGlj");
    assert!(
        github
            .downloaded_from
            .lock()
            .unwrap()
            .iter()
            .all(|repository| repository == REPOSITORY)
    );
    // Settled: the next run keeps them.
    github.downloaded_from.lock().unwrap().clear();
    sync(&github, &both(), &dir).await.unwrap();
    assert!(github.downloaded_from.lock().unwrap().is_empty());
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn each_download_takes_the_highest_version_any_repository_publishes() {
    let dir = std::env::temp_dir().join(format!("stoa-sources-{}", uuid::Uuid::now_v7()));
    let github = Releases::new();
    let read = |name: &str| -> Value { read_json(&dir.join(name)).unwrap() };
    github.publish(
        REPOSITORY,
        "android-v0.2.46",
        false,
        &[("stoa-android-0.2.46.apk", "apk 46", None)],
    );
    github.publish(
        OTHER,
        "android-v0.2.47",
        false,
        &[("stoa-android-0.2.47.apk", "apk 47", None)],
    );
    sync(&github, &both(), &dir).await.unwrap();
    assert_eq!(read("android.json")["version"], "0.2.47");
    assert!(
        github
            .downloaded_from
            .lock()
            .unwrap()
            .iter()
            .all(|repository| repository == OTHER)
    );
    assert!(!dir.join("downloads/stoa-android-0.2.46.apk").exists());

    // A list missing either repository's releases is a failed lookup: no version, files kept.
    github.set(OTHER, None);
    sync(&github, &both(), &dir).await.unwrap_err();
    assert!(read("android.json")["version"].is_null());
    assert!(dir.join("downloads/stoa-android-0.2.47.apk").is_file());
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_source_decides_which_published_versions_count() {
    let release = |tag: &str, prerelease: bool| {
        let version = tag.strip_prefix("android-v").unwrap();
        json!({"tag_name":tag,"draft":false,"prerelease":prerelease,"assets":[
            {"name":format!("stoa-android-{version}.apk")},
            {"name":format!("stoa-android-{version}.apk.sha256")}]})
    };
    let published = json!([
        release("android-v0.2.46", false),
        // Neither a release GitHub marks as a prerelease nor a version with a pre-release part is
        // stable.
        release("android-v0.2.50", true),
        release("android-v0.2.51-rc.1", false),
        // A draft and a version with build metadata never count.
        {"tag_name":"android-v0.2.52","draft":true,"prerelease":false,"assets":[]},
        release("android-v0.2.53+local", false)
    ]);
    assert_eq!(
        latest_download(&listed(published.clone()), "android", "android").as_deref(),
        Some("0.2.46")
    );
    let everything = |_: &Value, _: &semver::Version| true;
    let listed = vec![(
        ReleaseSource {
            repository: REPOSITORY.into(),
            accepts: everything,
        },
        published.as_array().unwrap().clone(),
    )];
    assert_eq!(
        latest_download(&listed, "android", "android").as_deref(),
        Some("0.2.51-rc.1")
    );
}

#[tokio::test]
async fn a_name_that_redirects_to_another_repository_publishes_nothing_from_it() {
    let dir = std::env::temp_dir().join(format!("stoa-redirect-{}", uuid::Uuid::now_v7()));
    let github = Releases::new();
    // The name redirects to the repository it was renamed to, whose releases it would list.
    github.publish(
        REPOSITORY,
        "android-v0.2.46",
        false,
        &[("stoa-android-0.2.46.apk", "apk 46", None)],
    );
    github
        .renamed
        .lock()
        .unwrap()
        .insert(REPOSITORY.into(), OTHER.into());
    sync(&github, &public(), &dir).await.unwrap_err();
    let android: Value = read_json(&dir.join("android.json")).unwrap();
    assert!(android["version"].is_null());
    assert!(github.downloads.lock().unwrap().is_empty());
    assert!(!dir.join("downloads.json").exists());
    // Every repository is checked the same way, and one that redirects fails the whole lookup.
    github.renamed.lock().unwrap().clear();
    github
        .renamed
        .lock()
        .unwrap()
        .insert(OTHER.into(), "owner/elsewhere".into());
    github.set(OTHER, Some(vec![]));
    sync(&github, &both(), &dir).await.unwrap_err();
    let android: Value = read_json(&dir.join("android.json")).unwrap();
    assert!(android["version"].is_null());
    assert!(github.downloads.lock().unwrap().is_empty());
    // Once the name is the repository's own, its releases are collected.
    github.renamed.lock().unwrap().clear();
    sync(&github, &public(), &dir).await.unwrap();
    let android: Value = read_json(&dir.join("android.json")).unwrap();
    assert_eq!(android["version"], "0.2.46");
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn a_release_repository_without_releases_keeps_what_was_collected() {
    let dir = std::env::temp_dir().join(format!("stoa-window-{}", uuid::Uuid::now_v7()));
    let github = Releases::new();
    github.publish(
        REPOSITORY,
        "desktop-v0.2.57",
        false,
        &[("stoa-desktop-0.2.57-windows-x64.exe", "win 57", None)],
    );
    github.publish(
        REPOSITORY,
        "android-v0.2.23",
        false,
        &[("stoa-android-0.2.23.apk", "apk 23", None)],
    );
    sync(&github, &public(), &dir).await.unwrap();
    let collected = fs::read_to_string(dir.join("downloads.json")).unwrap();
    // The releases move to a repository that has published none yet.
    github.set(REPOSITORY, Some(vec![]));
    sync(&github, &public(), &dir).await.unwrap();
    let listed: Value = read_json(&dir.join("downloads.json")).unwrap();
    let before: Value = serde_json::from_str(&collected).unwrap();
    assert_eq!(listed["downloads"], before["downloads"]);
    for name in [
        "stoa-desktop-0.2.57-windows-x64.exe",
        "stoa-android-0.2.23.apk",
    ] {
        assert!(dir.join("downloads").join(name).is_file(), "{name}");
    }
    let android: Value = read_json(&dir.join("android.json")).unwrap();
    assert_eq!(android["version"], "0.2.23");
    // A product never collected stays without a version.
    let daemon: Value = read_json(&dir.join("daemon.json")).unwrap();
    assert!(daemon["version"].is_null());
    // A failed lookup names no version; the files stay.
    github.set(REPOSITORY, None);
    sync(&github, &public(), &dir).await.unwrap_err();
    let android: Value = read_json(&dir.join("android.json")).unwrap();
    assert!(android["version"].is_null());
    assert!(dir.join("downloads/stoa-android-0.2.23.apk").is_file());
    // The next list names the version of the files still offered.
    github.set(REPOSITORY, Some(vec![]));
    sync(&github, &public(), &dir).await.unwrap();
    let android: Value = read_json(&dir.join("android.json")).unwrap();
    assert_eq!(android["version"], "0.2.23");
    for sources in [
        vec![],
        vec![ReleaseSource::stable("owner/name/extra")],
        vec![
            ReleaseSource::stable(REPOSITORY),
            ReleaseSource::stable(REPOSITORY),
        ],
    ] {
        assert!(sync(&github, &sources, &dir).await.is_err(), "{sources:?}");
    }
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn downloads_keep_only_the_newest_verified_file_of_each_kind() {
    let dir = std::env::temp_dir().join(format!("stoa-downloads-{}", uuid::Uuid::now_v7()));
    let github = Releases::new();
    let index = |dir: &PathBuf| {
        let value: Value = read_json(&dir.join("downloads.json")).unwrap();
        value["downloads"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["name"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    let files = |dir: &PathBuf| {
        let mut names = fs::read_dir(dir.join("downloads"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        names.sort();
        names
    };

    github.publish(
        REPOSITORY,
        "desktop-v0.2.57",
        false,
        &[("stoa-desktop-0.2.57-windows-x64.exe", "win 57", None)],
    );
    github.publish(
        REPOSITORY,
        "android-v0.2.23",
        false,
        &[("stoa-android-0.2.23.apk", "apk 23", None)],
    );
    sync(&github, &public(), &dir).await.unwrap();
    assert_eq!(
        index(&dir),
        [
            "stoa-desktop-0.2.57-windows-x64.exe",
            "stoa-android-0.2.23.apk"
        ]
    );
    let listed: Value = read_json(&dir.join("downloads.json")).unwrap();
    assert_eq!(listed["downloads"][0]["product"], "desktop");
    assert_eq!(listed["downloads"][0]["platform"], "windows-x64");
    assert_eq!(listed["downloads"][0]["version"], "0.2.57");
    assert_eq!(listed["downloads"][0]["size"], 6);

    // An unchanged release is not fetched again.
    let fetched = github.downloads.lock().unwrap().len();
    sync(&github, &public(), &dir).await.unwrap();
    assert_eq!(github.downloads.lock().unwrap().len(), fetched);

    // A newer release replaces the older file; the Mac installer joins once uploaded.
    github.publish(
        REPOSITORY,
        "desktop-v0.2.58",
        false,
        &[
            ("stoa-desktop-0.2.58-windows-x64.exe", "win 58", None),
            ("stoa-desktop-0.2.58-macos-arm64.dmg", "mac 58", None),
        ],
    );
    sync(&github, &public(), &dir).await.unwrap();
    assert_eq!(
        files(&dir),
        [
            "stoa-android-0.2.23.apk",
            "stoa-desktop-0.2.58-macos-arm64.dmg",
            "stoa-desktop-0.2.58-windows-x64.exe"
        ]
    );

    // A file that does not match its checksum is not kept; the previous one stays listed.
    github.publish(
        REPOSITORY,
        "android-v0.2.24",
        false,
        &[("stoa-android-0.2.24.apk", "tampered", Some("apk 24"))],
    );
    sync(&github, &public(), &dir).await.unwrap_err();
    assert!(index(&dir).contains(&"stoa-android-0.2.23.apk".to_owned()));
    assert!(!files(&dir).contains(&"stoa-android-0.2.24.apk".to_owned()));
    // `android.json` still named the version offered while the newer APK was fetched, and names
    // it after the APK failed to verify.
    assert_eq!(
        github.android_during_download.lock().unwrap().last(),
        Some(&json!("0.2.23"))
    );
    let android: Value = read_json(&dir.join("android.json")).unwrap();
    assert_eq!(android["version"], "0.2.23");
    // Once a newer APK verifies, it is the version, and the older one goes; a file the collector
    // did not name stays.
    fs::write(dir.join("downloads/notes.txt"), "someone else's").unwrap();
    fs::create_dir(dir.join("downloads/stoa-android-backup")).unwrap();
    github.publish(
        REPOSITORY,
        "android-v0.2.25",
        false,
        &[("stoa-android-0.2.25.apk", "apk 25", None)],
    );
    sync(&github, &public(), &dir).await.unwrap();
    let android: Value = read_json(&dir.join("android.json")).unwrap();
    assert_eq!(android["version"], "0.2.25");
    assert!(!dir.join("downloads/stoa-android-0.2.23.apk").exists());
    assert!(dir.join("downloads/notes.txt").is_file());
    assert!(dir.join("downloads/stoa-android-backup").is_dir());
    fs::remove_file(dir.join("downloads/notes.txt")).unwrap();
    fs::remove_dir(dir.join("downloads/stoa-android-backup")).unwrap();

    // Without a release list nothing is removed.
    github.set(REPOSITORY, None);
    sync(&github, &public(), &dir).await.unwrap_err();
    assert_eq!(index(&dir).len(), 3);
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn daemon_downloads_carry_their_signed_manifest_on_every_platform() {
    use sha2::Digest;
    let dir = std::env::temp_dir().join(format!("stoa-daemons-{}", uuid::Uuid::now_v7()));
    let github = Releases::new();
    // An Ed25519 signature is 64 bytes, 88 characters of padded base64.
    let signature = format!("{}==", "A".repeat(86));
    let sha = |content: &str| -> String {
        sha2::Sha256::digest(content.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    };
    let manifest = |platform: &str, archive: &str, sha256: &str| {
        json!({"schemaVersion":1,"version":"0.2.291","tag":"daemon-v0.2.291","commit":"a".repeat(40),
            "target":platform,"binary":{"asset":archive,"size":1,"sha256":sha256}})
        .to_string()
    };

    // An earlier collector kept the Apple Silicon file without a manifest.
    let mac = "stoa-daemon-0.2.290-macos-arm64.tar.gz";
    github.publish(
        REPOSITORY,
        "daemon-v0.2.290",
        false,
        &[(mac, "daemon mac 290", None)],
    );
    github.attach(
        REPOSITORY,
        "daemon-v0.2.290",
        "macos-arm64.json",
        &manifest("macos-arm64", mac, &sha("daemon mac 290")),
    );
    github.attach(
        REPOSITORY,
        "daemon-v0.2.290",
        "macos-arm64.json.sig",
        &signature,
    );
    sync(&github, &public(), &dir).await.unwrap();
    let mut listed: Value = read_json(&dir.join("downloads.json")).unwrap();
    listed["downloads"][0]
        .as_object_mut()
        .unwrap()
        .remove("manifest");
    fs::write(dir.join("downloads.json"), listed.to_string()).unwrap();

    let platforms = [
        "macos-arm64",
        "macos-x64",
        "linux-arm64",
        "linux-x64",
        "windows-x64",
    ];
    let archives: Vec<(String, String)> = platforms
        .iter()
        .map(|platform| {
            (
                format!("stoa-daemon-0.2.291-{platform}.tar.gz"),
                format!("daemon {platform}"),
            )
        })
        .collect();
    let files: Vec<(&str, &str, Option<&str>)> = archives
        .iter()
        .map(|(name, content)| (name.as_str(), content.as_str(), None))
        .collect();
    github.publish(REPOSITORY, "daemon-v0.2.291", false, &files);

    // Without the signed manifests the new release offers no Daemon; the kept one stays as it was.
    sync(&github, &public(), &dir).await.unwrap();
    let names = |dir: &PathBuf| -> Vec<(String, String)> {
        let listed: Value = read_json(&dir.join("downloads.json")).unwrap();
        listed["downloads"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry["product"] == "daemon")
            .map(|entry| {
                (
                    entry["platform"].as_str().unwrap().to_owned(),
                    entry["name"].as_str().unwrap().to_owned(),
                )
            })
            .collect()
    };
    assert_eq!(names(&dir), [("macos-arm64".to_owned(), mac.to_owned())]);

    for (platform, (archive, content)) in platforms.iter().zip(&archives) {
        let (named, sha256, sig) = match *platform {
            // Names another archive.
            "linux-arm64" => (
                "stoa-daemon-other.tar.gz".to_owned(),
                sha(content),
                signature.clone(),
            ),
            // Names another file's SHA-256: the kept Apple Silicon file is not replaced by it.
            "macos-arm64" => (archive.clone(), sha("something else"), signature.clone()),
            // Not an Ed25519 signature.
            "macos-x64" => (archive.clone(), sha(content), "AAAA".to_owned()),
            _ => (archive.clone(), sha(content), signature.clone()),
        };
        github.attach(
            REPOSITORY,
            "daemon-v0.2.291",
            &format!("{platform}.json"),
            &manifest(platform, &named, &sha256),
        );
        github.attach(
            REPOSITORY,
            "daemon-v0.2.291",
            &format!("{platform}.json.sig"),
            &sig,
        );
    }
    sync(&github, &public(), &dir).await.unwrap_err();
    assert_eq!(
        names(&dir),
        [
            ("macos-arm64".to_owned(), mac.to_owned()),
            (
                "linux-x64".to_owned(),
                "stoa-daemon-0.2.291-linux-x64.tar.gz".to_owned()
            ),
            (
                "windows-x64".to_owned(),
                "stoa-daemon-0.2.291-windows-x64.tar.gz".to_owned()
            ),
        ]
    );
    assert_eq!(
        fs::read(dir.join("downloads").join(mac)).unwrap(),
        b"daemon mac 290"
    );
    // The platforms offer different versions, and three failed to verify 0.2.291: no upgrade is
    // offered.
    let daemon: Value = read_json(&dir.join("daemon.json")).unwrap();
    assert!(daemon["version"].is_null());
    assert!(
        !dir.join("downloads/stoa-daemon-0.2.291-macos-arm64.tar.gz")
            .exists()
    );
    let listed: Value = read_json(&dir.join("downloads.json")).unwrap();
    let linux = listed["downloads"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["platform"] == "linux-x64")
        .unwrap();
    assert_eq!(linux["manifest"]["signature"], signature.as_str());
    assert_eq!(
        linux["manifest"]["text"],
        manifest(
            "linux-x64",
            "stoa-daemon-0.2.291-linux-x64.tar.gz",
            &sha("daemon linux-x64")
        )
    );

    // A release every platform verifies is the version Daemons upgrade to.
    let next: Vec<(String, String)> = platforms
        .iter()
        .map(|platform| {
            (
                format!("stoa-daemon-0.2.292-{platform}.tar.gz"),
                format!("daemon {platform} 292"),
            )
        })
        .collect();
    let files: Vec<(&str, &str, Option<&str>)> = next
        .iter()
        .map(|(name, content)| (name.as_str(), content.as_str(), None))
        .collect();
    github.publish(REPOSITORY, "daemon-v0.2.292", false, &files);
    for (platform, (archive, content)) in platforms.iter().zip(&next) {
        github.attach(
            REPOSITORY,
            "daemon-v0.2.292",
            &format!("{platform}.json"),
            &manifest(platform, archive, &sha(content)),
        );
        github.attach(
            REPOSITORY,
            "daemon-v0.2.292",
            &format!("{platform}.json.sig"),
            &signature,
        );
    }
    sync(&github, &public(), &dir).await.unwrap();
    let daemon: Value = read_json(&dir.join("daemon.json")).unwrap();
    assert_eq!(daemon["version"], "0.2.292");
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn each_download_comes_from_the_newest_release_carrying_it() {
    let pages = json!([
        {"tag_name":"desktop-v0.2.58","draft":false,"prerelease":false,"assets":[
            {"name":"stoa-desktop-0.2.58-windows-x64.exe"},
            {"name":"stoa-desktop-0.2.58-windows-x64.exe.sha256"}]},
        {"tag_name":"desktop-v0.2.57","draft":false,"prerelease":false,"assets":[
            {"name":"stoa-desktop-0.2.57-windows-x64.exe"},
            {"name":"stoa-desktop-0.2.57-windows-x64.exe.sha256"},
            {"name":"stoa-desktop-0.2.57-macos-arm64.dmg"},
            {"name":"stoa-desktop-0.2.57-macos-arm64.dmg.sha256"}]},
        {"tag_name":"desktop-v0.2.59","draft":true,"prerelease":false,"assets":[
            {"name":"stoa-desktop-0.2.59-windows-x64.exe"},
            {"name":"stoa-desktop-0.2.59-windows-x64.exe.sha256"}]}
    ]);
    assert_eq!(
        latest_download(&listed(pages.clone()), "desktop", "windows-x64").as_deref(),
        Some("0.2.58")
    );
    assert_eq!(
        latest_download(&listed(pages.clone()), "desktop", "macos-arm64").as_deref(),
        Some("0.2.57")
    );
    assert_eq!(
        latest_download(&listed(pages.clone()), "daemon", "macos-arm64"),
        None
    );
}

#[tokio::test]
async fn desktop_downloads_carry_their_signed_update_package() {
    let dir = std::env::temp_dir().join(format!("stoa-updates-{}", uuid::Uuid::now_v7()));
    let github = Releases::new();
    let desktop = |dir: &PathBuf, platform: &str| {
        let value: Value = read_json(&dir.join("downloads.json")).unwrap();
        value["downloads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["product"] == "desktop" && entry["platform"] == platform)
            .cloned()
            .unwrap()
    };
    let exe = "stoa-desktop-0.2.59-windows-x64.exe";
    let archive = "stoa-desktop-0.2.59-macos-arm64.app.tar.gz";
    github.publish(
        REPOSITORY,
        "desktop-v0.2.59",
        false,
        &[
            (exe, "win 59", None),
            ("stoa-desktop-0.2.59-macos-arm64.dmg", "dmg 59", None),
            (archive, "app 59", None),
        ],
    );

    // Until the release carries the signatures, the installers are offered without updates.
    sync(&github, &public(), &dir).await.unwrap();
    assert!(desktop(&dir, "macos-arm64").get("update").is_none());
    assert!(desktop(&dir, "windows-x64").get("update").is_none());
    assert!(!dir.join("downloads").join(archive).exists());

    // The Mac's package is signed after it is uploaded; the next run picks both up.
    github.attach(
        REPOSITORY,
        "desktop-v0.2.59",
        &format!("{exe}.sig"),
        "c2lnIHdpbg==\n",
    );
    github.attach(
        REPOSITORY,
        "desktop-v0.2.59",
        &format!("{archive}.sig"),
        "c2lnIG1hYw==\n",
    );
    let fetched = github.downloads.lock().unwrap().len();
    sync(&github, &public(), &dir).await.unwrap();
    let mac = desktop(&dir, "macos-arm64");
    assert_eq!(mac["update"]["name"], archive);
    assert_eq!(mac["update"]["size"], 6);
    assert_eq!(mac["update"]["signature"], "c2lnIG1hYw==");
    assert_eq!(
        fs::read(dir.join("downloads").join(archive)).unwrap(),
        b"app 59"
    );
    let windows = desktop(&dir, "windows-x64");
    assert_eq!(windows["update"]["name"], exe);
    assert_eq!(windows["update"]["sha256"], windows["sha256"]);
    assert_eq!(windows["update"]["signature"], "c2lnIHdpbg==");
    let new = github.downloads.lock().unwrap()[fetched..].to_vec();
    assert!(
        !new.contains(&exe.to_owned()),
        "the installer is not fetched again for its signature: {new:?}"
    );

    // Kept packages are not fetched again.
    let fetched = github.downloads.lock().unwrap().len();
    sync(&github, &public(), &dir).await.unwrap();
    assert_eq!(github.downloads.lock().unwrap().len(), fetched);
    assert_eq!(desktop(&dir, "macos-arm64")["update"]["name"], archive);

    // A newer release replaces both; without its signature the new installer has no update yet,
    // and the old package goes with the old installer.
    github.publish(
        REPOSITORY,
        "desktop-v0.2.60",
        false,
        &[
            ("stoa-desktop-0.2.60-windows-x64.exe", "win 60", None),
            ("stoa-desktop-0.2.60-macos-arm64.dmg", "dmg 60", None),
            (
                "stoa-desktop-0.2.60-macos-arm64.app.tar.gz",
                "tampered",
                Some("app 60"),
            ),
        ],
    );
    github.attach(
        REPOSITORY,
        "desktop-v0.2.60",
        "stoa-desktop-0.2.60-macos-arm64.app.tar.gz.sig",
        "c2ln",
    );
    github.attach(
        REPOSITORY,
        "desktop-v0.2.60",
        "stoa-desktop-0.2.60-windows-x64.exe.sig",
        "not base64!",
    );
    sync(&github, &public(), &dir).await.unwrap_err();
    let mac = desktop(&dir, "macos-arm64");
    assert_eq!(mac["version"], "0.2.60");
    assert!(
        mac.get("update").is_none(),
        "a package that fails its checksum is not offered"
    );
    let windows = desktop(&dir, "windows-x64");
    assert_eq!(windows["version"], "0.2.60");
    assert!(
        windows.get("update").is_none(),
        "a malformed signature is not offered"
    );
    let mut names = fs::read_dir(dir.join("downloads"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    names.sort();
    assert_eq!(
        names,
        [
            "stoa-desktop-0.2.60-macos-arm64.dmg",
            "stoa-desktop-0.2.60-windows-x64.exe"
        ]
    );
    fs::remove_dir_all(&dir).unwrap();
}
