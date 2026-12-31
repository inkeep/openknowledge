#!/bin/sh
source_path=$0
links=0
while [ -L "$source_path" ]; do
  links=$((links + 1))
  [ "$links" -le 40 ] || exit 69
  source_dir=${source_path%/*}
  target=$(/usr/bin/readlink "$source_path") || exit 69
  case "$target" in
    /*) source_path=$target ;;
    *) source_path=$source_dir/$target ;;
  esac
done
source_dir=$(CDPATH= cd -P "${source_path%/*}" 2>/dev/null && pwd)
contents=$(CDPATH= cd -P "$source_dir/../../.." 2>/dev/null && pwd)
app_path=${contents%/Contents}
app_name=${app_path##*/}
app_name=${app_name%.app}
runtime=$contents/MacOS/$app_name
cli=$contents/Resources/cli/project/openknowledge.mjs
if [ -z "$source_dir" ] || [ "$contents" = "$app_path" ] || [ ! -x "$runtime" ] || [ ! -f "$cli" ]; then
  case "$app_path" in
    *.app) product=$app_name ;;
    *) product=OpenKnowledge ;;
  esac
  echo "$product is being updated or was removed. Try again in a minute. If that does not help, reinstall $product, then choose Add on the command row under Settings > Agent connections > Connect outside apps." >&2
  exit 69
fi
helper="$contents/Frameworks/$app_name Server.app/Contents/MacOS/$app_name Helper"
[ -x "$helper" ] && runtime=$helper
export OK_NODE_OPTIONS="$NODE_OPTIONS"
unset NODE_OPTIONS
export ELECTRON_RUN_AS_NODE=1
if [ -z "${NODE_USE_ENV_PROXY+set}" ]; then
  export NODE_USE_ENV_PROXY=1
  for ok_proxy in "${http_proxy-${HTTP_PROXY-}}" "${https_proxy-${HTTPS_PROXY-}}"; do
    case "$ok_proxy" in
      '' | http://* | https://* | socks://* | socks5://*) ;;
      *) unset NODE_USE_ENV_PROXY ;;
    esac
  done
fi
ok_via_proxy=
case "${OK_LOOPBACK_VIA_SANDBOX_PROXY-}" in
  '') ;;
  codex)
    [ "${CODEX_NETWORK_PROXY_ACTIVE-}" = 1 ] && case "${http_proxy-${HTTP_PROXY-}}" in
      http://127.0.0.1:* | http://localhost:*) ok_via_proxy=1 ;;
    esac
    ;;
  *) [ -n "${SANDBOX_RUNTIME-}" ] && ok_via_proxy=1 ;;
esac
if [ -n "$ok_via_proxy" ]; then
  ok_bypass=
else
  ok_bypass=${no_proxy-${NO_PROXY-}}
  [ "$ok_bypass" = "*" ] || ok_bypass="localhost,127.0.0.1,::1${ok_bypass:+,$ok_bypass}"
fi
export NO_PROXY="$ok_bypass" no_proxy="$ok_bypass"
if [ -t 2 ] || [ ! -x /usr/bin/perl ] || ! command true 3>&2 2>/dev/null; then
  exec "$runtime" "$cli" "$@"
fi
ok_stderr=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/openknowledge.XXXXXX" 2>/dev/null) || exec "$runtime" "$cli" "$@"
if ! /usr/bin/mkfifo "$ok_stderr/fifo" 2>/dev/null; then
  /bin/rm -rf "$ok_stderr"
  exec "$runtime" "$cli" "$@"
fi
exec 5<>"$ok_stderr/fifo" 4>"$ok_stderr/fifo" 6<"$ok_stderr/fifo" 5>&-
/bin/rm -rf "$ok_stderr"
(
  trap '' HUP INT TERM
  exec /usr/bin/env -i /usr/bin/perl -e '
my ($held, $mid, $gone) = ("", 0, 0);
$SIG{PIPE} = "IGNORE";
my $cert = "ERROR: failed to copy trust settings of system certificate";
my $sign = "ERROR:electron/shell/common/mac/codesign_util.cc:";
sub starts { my ($s, $whole) = @_; substr($whole, 0, length $s) eq $s }
sub viable { my $h = shift; starts($h, $cert) || $h =~ /^\Q$cert\E-?[0-9]*\z/ || $h =~ m{^\[[0-9]*(?:/[0-9.]*)?\z} || ($h =~ m{^\[[0-9]+/[0-9.]+:(.*)\z}s && (starts($1, $sign) || $1 =~ /^\Q$sign\E[0-9]*(?:\] .*)?\z/s)) }
sub noise { $_[0] =~ /^\Q$cert\E-?[0-9]+\n\z/ || $_[0] =~ m{^\[[0-9]+/[0-9.]+:\Q$sign\E[0-9]+\] } }
sub emit { my $s = shift; while (length $s) { my $n = syswrite(STDOUT, $s); if (defined $n) { substr($s, 0, $n) = ""; next; } $!{EAGAIN} || $!{EINTR} or do { $gone = 1; return }; my $w = ""; vec($w, 1, 1) = 1; select(undef, $w, undef, undef); } }
while (sysread(STDIN, my $chunk, 65536)) {
  next if $gone;
  my $out = "";
  for my $part (split /(?<=\n)/, $chunk) {
    if ($mid) { $out .= $part; $mid = $part !~ /\n\z/; next; }
    $held .= $part;
    if ($held =~ /\n\z/) { $out .= $held unless noise($held); $held = ""; }
    elsif (!viable($held)) { $out .= $held; $held = ""; $mid = 1; }
  }
  emit($out);
}
emit($held) unless $gone;
'
) <&6 6<&- 4>&- >&2 &
exec 6<&- 2>&4 4>&-
exec "$runtime" "$cli" "$@"
