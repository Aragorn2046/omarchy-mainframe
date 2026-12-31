#!/bin/bash
# Bash builtins only: opening the panel must not cost a process per file, and
# an abandoned run must not leave a helper behind on a stuck read.
#
# stdout records, one per line ("\n" and "\\" escaped inside <text>):
#   MARK 1
#   NET <hardware interface>
#   ROOT <mount source, as written in /proc/self/mounts>
#   DIR <btrfs-uuid>
#   F <read time in microseconds> <path> <text>
LC_ALL=C
exec 2>/dev/null
nl=$'\n'
bs='\'

# Sysfs uses symlinks, but their targets must remain inside proc or sys.
# An existing file that cannot be read gives an empty text.
slurp() {
  text=""
  case "$1" in *[[:space:]]*|*/../*|*/..) return 1 ;; /proc/*|/sys/*) ;; *) return 1 ;; esac
  [ -f "$1" ] && [ ! -L "$1" ] && cd -P -- "${1%/*}" || return 1
  case "$PWD/" in /proc/*|/sys/*) ;; *) return 1 ;; esac
  at=${EPOCHREALTIME//[!0-9]/}
  IFS= read -r -N 65537 text <"$1"
  if [ ${#text} -gt 65536 ]; then
    text=${text:0:65536}
    case "$text" in *"$nl"*) text=${text%"$nl"*}$nl ;; *) text="" ;; esac
  fi
  return 0
}

emit() {
  slurp "$1" || return 0
  local out=${text//"$bs"/"$bs$bs"}
  printf 'F %s %s %s\n' "$at" "$1" "${out//"$nl"/"${bs}n"}"
}

# A residency read wakes a powered-down GPU.
asleep() {
  case "${text//[[:space:]]/}" in suspended|suspending) return 0 ;; esac
  return 1
}

discover() {
  local source mount rest path i base dev dir

  while read -r source mount rest; do
    if [ "$mount" = / ]; then
      printf 'ROOT %s\n' "$source"
      break
    fi
  done </proc/self/mounts

  for i in {0..31}; do
    base="/sys/class/hwmon/hwmon${i}"
    slurp "$base/name" || continue
    case "${text//[[:space:]]/}" in coretemp|k10temp|x86_pkg_temp) ;; *) continue ;; esac
    emit "$base/name"
    for path in "$base"/temp*_label "$base"/temp*_input; do emit "$path"; done
  done

  for i in {0..7}; do
    dev="/sys/class/drm/card${i}/device"
    [ -f "$dev/uevent" ] || continue
    emit "$dev/uevent"
    emit "$dev/boot_vga"
    emit "$dev/power/runtime_status"
    asleep && continue
    for path in "$dev"/tile[0-3]/gt[0-3]/gtidle/{idle_residency_ms,name} \
      {"/sys/class/drm/card${i}","$dev"}/gt/gt[0-3]/{rc6_residency_ms,gtidle/idle_residency_ms} \
      "$dev/gpu_busy_percent"; do
      emit "$path"
    done
  done

  for path in /sys/class/power_supply/BAT[0-3]/{capacity,status} /sys/class/block/dm-*/dm/name; do
    emit "$path"
  done

  for dir in /sys/fs/btrfs/*-*; do
    [ -d "$dir" ] || continue
    printf 'DIR %s\n' "${dir##*/}"
    for path in "$dir"/devices/*/size; do emit "$path"; done
  done
}

sample() {
  local gate=closed path
  for path in /sys/class/net/*/device; do
    path=${path%/device}
    [ -e "$path/device" ] && printf 'NET %s\n' "${path##*/}"
  done
  while [ $# -ge 2 ]; do
    case "$1" in
      --rt)
        # Each gated path belongs to the preceding --rt group. A GPU without
        # a runtime_status file is read; a path outside proc and sys is not.
        gate=closed
        emit "$2"
        case "$2" in /proc/*|/sys/*) asleep || gate=open ;; esac
        ;;
      --gated) [ "$gate" = open ] && emit "$2" ;;
      --file) emit "$2" ;;
    esac
    shift 2
  done
}

mode="${1:-}"
shift
printf 'MARK 1\n'
case "$mode" in
  discover) discover ;;
  sample) sample "$@" ;;
  *) exit 2 ;;
esac
exit 0
