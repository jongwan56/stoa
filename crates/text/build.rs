//! Embeds every catalog under `resources/<language>/<area>.json`.
use std::{env, fmt::Write, fs, path::PathBuf};

fn main() {
    let root =
        PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("Cargo sets it")).join("resources");
    println!("cargo:rerun-if-changed={}", root.display());
    let mut files = Vec::new();
    for language in fs::read_dir(&root).expect("resources exist") {
        let language = language.expect("readable").path();
        println!("cargo:rerun-if-changed={}", language.display());
        for area in fs::read_dir(&language).expect("readable") {
            let area = area.expect("readable").path();
            if area
                .extension()
                .is_some_and(|extension| extension == "json")
            {
                println!("cargo:rerun-if-changed={}", area.display());
                files.push(area);
            }
        }
    }
    files.sort();
    let mut generated = String::from("pub(crate) static FILES: &[(&str, &str, &str)] = &[\n");
    for file in files {
        let language = file
            .parent()
            .and_then(|path| path.file_name())
            .and_then(|name| name.to_str())
            .expect("a language directory");
        let area = file
            .file_stem()
            .and_then(|name| name.to_str())
            .expect("an area name");
        writeln!(
            generated,
            "    ({language:?}, {area:?}, include_str!({:?})),",
            file.display().to_string()
        )
        .expect("writes to a string");
    }
    generated.push_str("];\n");
    let out = PathBuf::from(env::var("OUT_DIR").expect("Cargo sets it"));
    fs::write(out.join("catalogs.rs"), generated).expect("OUT_DIR is writable");
}
