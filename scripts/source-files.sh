# The source files a build may send into a container: those Git tracks or would track, so ignored
# credentials, keys, dependencies and build output stay on this machine. Source it, then
#
#   source_files <directory> > <list>
#   tar -C <directory> --no-recursion --null -T <list> -cf - | docker run -i ...
#
# Git lists the files relative to the directory, even when it is part of a larger checkout. A tree
# without Git metadata, such as one `git archive` made (as `release-desktop.sh` builds from) or an
# unpacked source archive, is listed by Git as well, through a throwaway repository, so its own
# `.gitignore` rules, negations included, still apply, and only they: not this machine's global
# excludes, which could leave out a file the repository commits. Git metadata that git cannot read fails,
# since the checkout's own rules are then unknown. Only regular files and symlinks are listed: a
# tracked file deleted, or replaced by a directory, in the working tree is not, and nothing inside
# such a directory is.

source_files() {
  local root=${1:?usage: source_files <directory>}
  local file
  source_file_candidates "${root}" | while IFS= read -r -d '' file; do
    if [ -L "${root}/${file}" ] || [ -f "${root}/${file}" ]; then
      printf '%s\0' "${file}"
    fi
  done
}

source_file_candidates() {
  local root=$1
  if git -C "${root}" rev-parse --git-dir >/dev/null 2>&1; then
    git -C "${root}" ls-files -z --cached --others --exclude-standard --deduplicate
    return
  fi
  local directory
  directory=$(cd "${root}" && pwd -P)
  while :; do
    if [ -e "${directory}/.git" ]; then
      echo "git cannot read the checkout at ${directory}, so its ignore rules are unknown" >&2
      return 1
    fi
    [ "${directory}" = / ] && break
    directory=$(dirname "${directory}")
  done
  local throwaway status=0
  throwaway=$(mktemp -d)
  git init -q --bare "${throwaway}" \
    && git --git-dir="${throwaway}" --work-tree="${root}" \
      ls-files -z --others --exclude-per-directory=.gitignore \
    || status=$?
  rm -rf "${throwaway}"
  return "${status}"
}
