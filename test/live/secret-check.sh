# Sourced by the live scripts. Never prints a secret.
#
# secret_trim <value>: the value without blank space (spaces, tabs, line breaks) before and after it.
# A secret saved with its final line break is the usual case: GitHub keeps it, and `grep -q "$KEY"` then gets two patterns,
# the key and an EMPTY one, and an empty pattern matches every line (run 48577793157 "failed" doctor: the key was printed).
secret_trim() { local s="$1"; s="${s#"${s%%[![:space:]]*}"}"; s="${s%"${s##*[![:space:]]}"}"; printf '%s' "$s"; }
#
# secret_printed <min length> <secret> <file or folder>...
#   0: the secret (trimmed) is in one of the files, as plain text: it was printed or written.
#   1: it is not.
#   2: the check cannot be made, which a caller must count as a failure: the trimmed secret is shorter than <min length>
#      (an empty or tiny secret is "found" everywhere or nowhere, so the check would say nothing), or it has blank space
#      inside it (grep would split it into several patterns), or a file could not be read.
secret_printed() {
  local min="$1" s; s="$(secret_trim "$2")"; shift 2
  if [ "${#s}" -lt "$min" ]; then echo "(the secret is ${#s} characters long without its blank space, under $min: this check cannot be made)"; return 2; fi
  case "$s" in *[[:space:]]*) echo "(the secret has blank space inside it: this check cannot be made)"; return 2;; esac
  LC_ALL=C command grep -rqF -- "$s" "$@"; local code=$?
  [ $code -le 1 ] && return $code; echo "(a file to check could not be read)"; return 2
}
