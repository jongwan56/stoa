# Keeps the builder's paths out of release binaries. Source it in a release build, after any
# change to HOME, CARGO_HOME, RUSTUP_HOME or CARGO_TARGET_DIR:
#
#   . scripts/release-paths.sh <checkout>
#
# It exports the Rust flags that rewrite the home directory, the Cargo and rustup homes, the Cargo
# target directory and the checkout to fixed names, and defines `release_paths_clang_cl`, which
# does the same for C code a Windows build compiles, and `release_paths_check <file or
# directory>...`, which fails when a built artifact still names the home directory, the Cargo or
# rustup home, the target directory or the checkout, or cannot be read.

release_paths_root=$(cd "${1:?usage: . scripts/release-paths.sh <checkout>}" && pwd -P)
# The paths `release_paths_check` looks for. A target directory already named `/target`, as in the
# build containers, is the name it is remapped to, so only another one is looked for.
release_paths_checked=(
    "${HOME:?}" "${CARGO_HOME:-${HOME}/.cargo}" "${RUSTUP_HOME:-${HOME}/.rustup}"
    "${release_paths_root}"
)
if [ -n "${CARGO_TARGET_DIR:-}" ] && [ "${CARGO_TARGET_DIR}" != /target ]; then
    release_paths_checked+=("${CARGO_TARGET_DIR}")
fi
# From the most general to the most specific: rustc and C compilers apply the last prefix that
# matches.
release_paths_maps=(
    "${HOME}=/builder"
    "${CARGO_HOME:-${HOME}/.cargo}=/cargo"
    "${RUSTUP_HOME:-${HOME}/.rustup}=/rustup"
)
if [ -n "${CARGO_TARGET_DIR:-}" ]; then
    release_paths_maps+=("${CARGO_TARGET_DIR}=/target")
fi
release_paths_maps+=("${release_paths_root}=/stoa")
release_paths_flags=()
for release_paths_map in "${release_paths_maps[@]}"; do
    release_paths_flags+=("--remap-path-prefix=${release_paths_map}")
done
# The unit separator lets a path contain spaces. Cargo then ignores RUSTFLAGS and every
# `rustflags` setting, so a release build that needs more flags adds them here.
CARGO_ENCODED_RUSTFLAGS=$(IFS=$'\x1f'; printf '%s' "${release_paths_flags[*]}")
export CARGO_ENCODED_RUSTFLAGS
unset RUSTFLAGS release_paths_flags release_paths_map

# For a Windows build through cargo-xwin: remaps the paths C sources name with `__FILE__`, such as
# aws-lc's errors. clang-cl puts the options in `CL` before its command line, which no compiler
# for the build machine reads, and takes the prefix map only through `/clang:`. (`_CL_` would go
# after the `--` that cc-rs puts before the source.) Paths must not contain spaces here.
release_paths_clang_cl() {
    local map
    CL=""
    for map in "${release_paths_maps[@]}"; do
        CL+=" /clang:-ffile-prefix-map=${map}"
    done
    export CL
}

release_paths_check() {
    local artifact
    for artifact in "$@"; do
        if [ ! -e "${artifact}" ]; then
            echo "${artifact} does not exist" >&2
            return 1
        fi
    done
    # Each path in single-byte text and in UTF-16LE, as Windows executables also hold strings: the
    # path itself or anything under it, but not a longer name that begins with it. Every file must
    # be readable.
    perl -e '
        use strict;
        use warnings;
        use Encode qw(decode encode);
        use File::Find;
        my $count = shift @ARGV;
        my @paths = splice @ARGV, 0, $count;
        my @patterns = map {
            my $wide = encode("UTF-16LE", decode("UTF-8", $_, Encode::FB_CROAK | Encode::LEAVE_SRC));
            ([$_, qr/\Q$_\E(?![A-Za-z0-9._-])/],
             [$_, qr/\Q$wide\E(?![A-Za-z0-9._-]\x00)/])
        } @paths;
        my $failed = 0;
        local $SIG{__WARN__} = sub { print STDERR @_; $failed = 1 };
        my @files;
        # Symlinks are followed, so the file a link names is checked; one that names nothing fails.
        # A file or directory reached twice, as in a framework through Versions/Current, is
        # checked once.
        find({ no_chdir => 1, follow => 1, follow_skip => 2, wanted => sub {
            if (-f $_) { push @files, $_ }
            elsif (!-e $_) { print STDERR "$_ names no file to check for build paths\n"; $failed = 1 }
        } }, @ARGV);
        for my $file (@files) {
            my ($handle, $data);
            unless (open($handle, "<:raw", $file) and defined($data = do { local $/; <$handle> })) {
                print STDERR "$file could not be read for build paths\n";
                $failed = 1;
                next;
            }
            my %named;
            for my $pattern (@patterns) {
                my ($path, $regex) = @$pattern;
                next if $named{$path} or $data !~ $regex;
                print STDERR "$file contains the build path $path\n";
                $named{$path} = 1;
                $failed = 1;
            }
        }
        exit $failed;
    ' "${#release_paths_checked[@]}" "${release_paths_checked[@]}" "$@"
}
