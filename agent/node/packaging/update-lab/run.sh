#!/usr/bin/env bash
# The update lab (ADR-0042 §10, pieces 2 and 3): the switch to a new version of the
# node agent and the way back, on hosts that are containers with a real
# systemd. The guard and the links are the real ones; the agent is a stand-in
# and the root helper the end-to-end build, which can hold at one step. There
# the container is killed and started again: a power cut at that step. It is
# not one of hardware: what a disk had not written yet is not lost here; the
# order of the syncs is checked by the package's own tests.
#
# Usage: agent/node/packaging/update-lab/run.sh [scenario...]
#        LAB_IMAGE names an existing image with systemd; without it the
#        Dockerfile next to this script is built.
set -euo pipefail
cd "$(dirname "$0")/../.."
work="$(mktemp -d)"
prefix="update-lab-$$"
cleanup() {
  docker ps -aq --filter "name=^$prefix-" | xargs -r docker rm -f > /dev/null
  rm -rf "$work"
}
trap cleanup EXIT

image="${LAB_IMAGE:-exponetdb-update-lab}"
if [ -z "${LAB_IMAGE:-}" ]; then
  bash ../../tooling/ci/pull-images.sh packaging/update-lab/Dockerfile
  docker build -q -t "$image" packaging/update-lab > /dev/null
fi
CGO_ENABLED=0 go build -o "$work/pack" ./packaging/update-lab/pack
for v in 1.0.0 1.1.0; do
  CGO_ENABLED=0 go build -tags e2e -trimpath -ldflags "-s -w -X main.version=$v" -o "$work/helper-$v" ./cmd/exponetdb-node-helper
done
release() { # name version flags...
  "$work/pack" -version "$2" -out "$work/releases/$1" "${@:3}"
  chmod 0755 "$work/releases/$1"/exponetdb-node*
}
release old 1.0.0-e2e -helper "$work/helper-1.0.0"
release good 1.1.0-e2e -helper "$work/helper-1.1.0"
release crash 1.1.0-e2e -helper "$work/helper-1.1.0" -agent crash
release badhelper 1.1.0-e2e
for unit in exponetdb-node.service exponetdb-node-helper.service exponetdb-node-helper.socket; do
  release "bad-$unit" 1.1.0-e2e -helper "$work/helper-1.1.0" -broken-unit "$unit"
done

fail() { echo "FAILED $scenario: $1" >&2; on journalctl --no-pager -n 40 -u 'exponetdb-node*' >&2 || true; exit 1; }
on() { docker exec "$host" "$@"; }
lab() { docker exec -e EXPONETDB_NODE_HELPER_E2E_UPDATE=/etc/update-lab.json "$host" "$@" 2> /dev/null; }
until_true() { # seconds command...
  local end=$((SECONDS + $1)); shift
  until "$@" 2> /dev/null; do
    [ "$SECONDS" -lt "$end" ] || return 1
    sleep 0.2
  done
}
booted() { local s; s="$(on systemctl is-system-running || true)"; [[ $s == running || $s == degraded ]]; }
record() { on cat /var/lib/exponetdb-node-update/record.json; }
state_is() { [[ "$(record)" == *"\"state\":\"$1\""* ]]; }
closed() { [[ "$(record)" == *'"closed":true'* ]]; }
held() { on test -e /run/update-lab-held; }
version_of() { on readlink "/usr/lib/exponetdb-node/$1"; }

host_up() { # deadline
  host="$prefix-$scenario"
  docker run -d --name "$host" --privileged --cgroupns=private --tmpfs /run --tmpfs /tmp "$image" > /dev/null
  until_true 60 booted || fail "the host did not start"
  "$work/pack" -settings "$1" > "$work/settings-$scenario"
  docker cp -q "$work/settings-$scenario" "$host:/etc/update-lab.json"
  docker cp -q "$work/releases" "$host:/opt/releases"
  docker cp -q packaging/sysusers.d/exponetdb-node.conf "$host:/usr/lib/sysusers.d/exponetdb-node.conf"
  on systemd-sysusers 2> /dev/null
  for unit in guard settle; do
    on mkdir -p "/etc/systemd/system/exponetdb-node-update-$unit.service.d"
    on sh -c "printf '[Service]\nEnvironment=EXPONETDB_NODE_HELPER_E2E_UPDATE=/etc/update-lab.json\n' > /etc/systemd/system/exponetdb-node-update-$unit.service.d/lab.conf"
  done
  lab /opt/releases/old/exponetdb-node-helper-1.0.0-e2e-linux-amd64 install --enable \
    --from /opt/releases/old --manifest /opt/releases/old/manifest.json --signature /opt/releases/old/manifest.json.sig > /dev/null \
    || fail "the first installation"
  on systemctl start exponetdb-node-helper.socket exponetdb-node.service
}
order() { lab exponetdb-node-helper lab-prepare "/opt/releases/$1"; }
confirm() { lab exponetdb-node-helper lab-confirm "/opt/releases/$1"; }
# The same through the root helper in its own unit, with a job signed for this
# host and sent by the agent's user (piece 3).
enroll() {
  "$work/pack" -host "$work/etc-$scenario"
  on mkdir -p /etc/exponetdb-node /etc/postgresql # the unit names both
  docker cp -q "$work/etc-$scenario/." "$host:/etc/exponetdb-node/"
  docker cp -q "$work/pack" "$host:/opt/pack"
  on sh -c 'chown -R root:root /etc/exponetdb-node && chmod 0755 /etc/exponetdb-node /opt/pack && chmod 0600 /etc/exponetdb-node/helper-trust.json'
  drop_in exponetdb-node-helper.service '[Service]\nEnvironment=EXPONETDB_NODE_HELPER_E2E_UPDATE=/etc/update-lab.json EXPONETDB_NODE_E2E_CLOCK=synchronized\n'
  on systemctl daemon-reload
}
as_agent() { on runuser -u exponetdb-node -- /opt/pack "$@"; }
job_order() { # release; sets update
  as_agent -deliver "/opt/releases/$1" || return 1
  update="$(as_agent -job start -release "/opt/releases/$1")" || return 1
  update="${update#*\"updateId\":\"}"; update="${update%%\"*}"
}
job_confirm() { as_agent -job confirm -release "/opt/releases/$1" -update "$update" > /dev/null; }
guard_runs() { on systemctl -q is-active exponetdb-node-update-guard.service; }
hold() { on sh -c "printf '%s' '$1' > /run/update-lab-hold"; }
drop_in() { on sh -c "mkdir -p /etc/systemd/system/$1.d && printf '$2' > /etc/systemd/system/$1.d/fault.conf"; }
kill_guard() { # the next hold, or none
  on rm -f /run/update-lab-held /run/update-lab-hold
  [ -z "$1" ] || hold "$1"
  on systemctl kill -s KILL exponetdb-node-update-guard.service
}
power_cut() {
  docker kill "$host" > /dev/null
  docker start "$host" > /dev/null
  until_true 60 booted || fail "the host did not come back"
}
expect() { # state reason version
  until_true 60 closed || fail "still open: $(record)"
  [[ "$(record)" == *"\"state\":\"$1\""*"\"reason\":\"$2\""* ]] || fail "expected $1 ($2): $(record)"
  runs "$3"
}
running() { # version: the one the agent's process was started from
  on sh -c "tr '\\0' '\\n' < /proc/\$(systemctl show -p MainPID --value exponetdb-node.service)/environ | grep -qx LAB_VERSION=$1-e2e"
}
runs() { # version: links, the running program and the unit files systemd has read agree
  local dir="versions/$1-e2e"
  [ "$(version_of current)" = "$dir" ] && [ "$(version_of guard)" = "$dir" ] || fail "links: $(version_of current), $(version_of guard)"
  until_true 15 on systemctl -q is-active exponetdb-node.service || fail "the agent does not run"
  until_true 15 on systemctl -q is-active exponetdb-node-helper.socket || fail "the socket does not listen"
  until_true 5 running "$1" || fail "another version runs"
  # What systemd has read, not what lies on the disk: it does not notice older files.
  for unit in exponetdb-node.service exponetdb-node-helper.socket exponetdb-node-helper.service; do
    [[ "$(on systemctl show -p Description --value "$unit")" == "$1-e2e "* ]] || fail "systemd has read another $unit"
  done
  until_true 15 on sh -c '! systemctl -q is-active exponetdb-node-update-guard.service' || fail "the guard still runs"
}

run_scenario() {
  scenario="$1"
  case "$scenario" in
    confirmed)
      host_up 60; order good || fail order
      until_true 30 state_is watching || fail "not switched"
      confirm good || fail confirm
      expect confirmed "" 1.1.0
      power_cut; runs 1.1.0 ;;
    from-copied-files)
      # A host installed file by file (node-runbook.md §2) moves into the layout.
      host_up 60
      on sh -c 'systemctl stop exponetdb-node.service exponetdb-node-helper.socket exponetdb-node-helper.service
        cd /etc/systemd/system && rm -rf /usr/lib/exponetdb-node /var/lib/exponetdb-node-update *.wants/exponetdb-node* exponetdb-node*.service exponetdb-node*.socket
        cd /opt/releases/old && install -m 0755 exponetdb-node-1.0.0-e2e-linux-amd64 /usr/bin/exponetdb-node
        install -m 0755 exponetdb-node-helper-1.0.0-e2e-linux-amd64 /usr/sbin/exponetdb-node-helper
        install -m 0644 systemd/exponetdb-node.service systemd/exponetdb-node-helper.* /etc/systemd/system/
        systemctl daemon-reload && systemctl enable --now exponetdb-node-helper.socket exponetdb-node.service' 2> /dev/null || fail "the copied installation"
      ! order good || fail "an update without the layout"
      on systemctl stop exponetdb-node.service exponetdb-node-helper.socket exponetdb-node-helper.service
      lab /opt/releases/old/exponetdb-node-helper-1.0.0-e2e-linux-amd64 install \
        --from /opt/releases/old --manifest /opt/releases/old/manifest.json --signature /opt/releases/old/manifest.json.sig > /dev/null || fail install
      power_cut; runs 1.0.0
      order good || fail order
      until_true 30 state_is watching || fail "not switched"
      confirm good || fail confirm
      expect confirmed "" 1.1.0 ;;
    by-job)
      host_up 60; enroll
      [[ "$(as_agent -job status)" == *'"update":null'* ]] || fail "a status before the first update"
      job_order good || fail order
      until_true 30 state_is watching || fail "not switched"
      ! as_agent -job start -release /opt/releases/good > /dev/null 2>&1 || fail "a second order"
      until_true 15 job_confirm good || fail confirm
      expect confirmed "" 1.1.0
      [[ "$(as_agent -job status)" == *'"helperVersion":"1.1.0-e2e"'*'"state":"confirmed"'* ]] || fail "$(as_agent -job status)" ;;
    by-job-unconfirmed)
      host_up 5; enroll; job_order good || fail order; expect returned not_confirmed_in_time 1.0.0
      [[ "$(as_agent -job status)" == *'"helperVersion":"1.0.0-e2e"'*'"state":"returned"'* ]] || fail "$(as_agent -job status)" ;;
    by-job-forged)
      # What the release key did not sign stays out, whoever delivers it.
      host_up 60; enroll; as_agent -deliver /opt/releases/good || fail deliver
      on sh -c 'cd /var/lib/exponetdb-node/update && for f in ????????????????????????????????*; do echo >> "$f"; done'
      [[ "$(as_agent -job start -release /opt/releases/good 2>&1 || true)" == *"is not the file the manifest names"* ]] || fail "a changed file was accepted"
      ! record 2> /dev/null || fail "a record"
      runs 1.0.0
      job_order good || fail order
      until_true 30 state_is watching || fail "not switched"
      until_true 15 job_confirm good || fail confirm
      expect confirmed "" 1.1.0 ;;
    guard-stopped)
      # The helper starts the guard of an open update again.
      host_up 60; enroll; job_order good || fail order
      until_true 30 state_is watching || fail "not switched"
      on systemctl stop exponetdb-node-update-guard.service
      ! guard_runs || fail "the guard still runs"
      on systemctl restart exponetdb-node-helper.service || fail "the helper did not start"
      until_true 15 guard_runs || fail "the guard was not started again"
      until_true 15 job_confirm good || fail confirm
      expect confirmed "" 1.1.0 ;;
    unconfirmed) host_up 5; order good || fail order; expect returned not_confirmed_in_time 1.0.0 ;;
    agent-crashes) host_up 60; order crash || fail order; expect returned agent_restarts 1.0.0 ;;
    helper-crashes)
      host_up 60; order badhelper || fail order
      until_true 30 state_is watching || fail "not switched"
      on systemctl start exponetdb-node-helper.service || true
      expect returned helper_failed 1.0.0 ;;
    agent-unit-broken) host_up 5; order bad-exponetdb-node.service || fail order; expect returned not_confirmed_in_time 1.0.0 ;;
    helper-unit-broken) host_up 60; order bad-exponetdb-node-helper.service || fail order; expect returned helper_failed 1.0.0 ;;
    socket-unit-broken) host_up 60; order bad-exponetdb-node-helper.socket || fail order; expect returned helper_failed 1.0.0 ;;
    return-fails)
      host_up 5; order good || fail order
      until_true 30 state_is watching || fail "not switched"
      on sh -c 'printf "#!/bin/sh\nexit 3\n" > /usr/lib/exponetdb-node/versions/1.0.0-e2e/exponetdb-node'
      until_true 60 closed || fail "still open"
      state_is return_failed || fail "$(record)"
      [ "$(version_of current)" = versions/1.0.0-e2e ] || fail link ;;
    guard-killed)
      host_up 60; order good || fail order
      until_true 30 state_is watching || fail "not switched"
      on systemctl kill -s KILL exponetdb-node-update-guard.service
      until_true 30 sh -c "docker exec $host grep -q '\"attempt\":2' /var/lib/exponetdb-node-update/record.json" || fail "the guard did not come back"
      confirm good || fail confirm
      expect confirmed "" 1.1.0 ;;
    restarts-in-the-watch)
      host_up 600; order good || fail order
      until_true 30 state_is watching || fail "not switched"
      power_cut; until_true 30 state_is watching || fail "$(record)"
      power_cut; expect returned watch_restarted 1.0.0 ;;
    guard-killed-in-the-switch)
      host_up 60; hold "stopped 1"; order good || fail order
      until_true 30 held || fail "never held"
      kill_guard "before-write-abandoned 1"; until_true 40 held || fail "never held again"
      kill_guard ""; expect abandoned guard_restarted 1.0.0 ;;
    settle-fails)
      # The agent starts from the new version's link before the guard does.
      host_up 60; hold "link-current 1"; order good || fail order
      until_true 30 held || fail "never held"
      drop_in exponetdb-node-update-settle.service '[Service]\nExecStart=\nExecStart=/bin/false\n'
      drop_in exponetdb-node-update-guard.service '[Service]\nExecStartPre=/bin/sleep 3\n'
      power_cut; expect abandoned guard_restarted 1.0.0 ;;
    reload-fails)
      host_up 60; hold "link-current 1"; order good || fail order
      until_true 30 held || fail "never held"
      drop_in exponetdb-node-update-settle.service '[Service]\nBindReadOnlyPaths=/bin/false:/usr/bin/systemctl\n'
      power_cut; expect abandoned guard_restarted 1.0.0 ;;
    socket-fails)
      host_up 5; order good || fail order
      until_true 30 state_is watching || fail "not switched"
      drop_in exponetdb-node-helper.socket '[Socket]\nExecStartPre=/bin/false\n'
      until_true 60 closed || fail "still open: $(record)"
      state_is return_failed || fail "$(record)"
      until_true 5 running 1.0.0 || fail "the agent does not run without the socket" ;;
    helper-keeps-the-lock)
      host_up 5; order good || fail order
      until_true 30 state_is watching || fail "not switched"
      drop_in exponetdb-node-helper.service '[Service]\nType=exec\nExecStart=\nExecStart=/usr/bin/flock /var/lib/exponetdb-node-update/lock /bin/sleep 900\nReadWritePaths=\nReadWritePaths=/var/lib/exponetdb-node-update\n'
      on systemctl daemon-reload
      on systemctl start exponetdb-node-helper.service || fail "the helper did not start"
      expect returned not_confirmed_in_time 1.0.0
      [[ "$(on journalctl --no-pager -u exponetdb-node-update-guard.service)" == *"the lock is not free"* ]] || fail "the lock was free" ;;
    no-inodes)
      host_up 8
      on sh -c 'systemctl stop exponetdb-node.service exponetdb-node-helper.socket && cp -a /usr/lib/exponetdb-node /opt/save &&
        mount -t tmpfs -o nr_inodes=200,mode=755 lab /usr/lib/exponetdb-node && cp -a /opt/save/. /usr/lib/exponetdb-node/ &&
        systemctl start exponetdb-node-helper.socket exponetdb-node.service' || fail mount
      order good || fail order
      until_true 30 state_is watching || fail "not switched"
      on sh -c 'i=0; while touch /usr/lib/exponetdb-node/versions/f$i; do i=$((i+1)); done' 2> /dev/null || true
      ! on touch /usr/lib/exponetdb-node/x 2> /dev/null || fail "there is still room"
      expect returned not_confirmed_in_time 1.0.0 ;;
    reload-refused)
      # systemd refuses every reload while /run is nearly full.
      host_up 60; hold "stopped 1"; order good || fail order
      until_true 30 held || fail "never held"
      on sh -c 'dd if=/dev/zero of=/run/fill bs=1M count=$(( $(df -BM --output=avail /run | tail -1 | tr -dc 0-9) - 8 )) status=none'
      ! on systemctl daemon-reload 2> /dev/null || fail "the reload works"
      kill_guard ""
      sleep 25
      ! closed || fail "closed: $(record)"
      running 1.0.0 || fail "the old version does not run"
      on rm /run/fill
      expect abandoned guard_restarted 1.0.0 ;;
    helper-hangs)
      host_up 5; order good || fail order
      until_true 30 state_is watching || fail "not switched"
      drop_in exponetdb-node-helper.service '[Service]\nType=exec\nKillMode=process\nExecStart=\nExecStart=/bin/sh -c "trap : TERM; while :; do /bin/sleep 1; done"\nReadWritePaths=\n'
      on systemctl daemon-reload
      on systemctl start exponetdb-node-helper.service || fail "the helper did not start"
      until_true 60 state_is returned || fail "$(record)"
      expect returned not_confirmed_in_time 1.0.0 ;;
    umask)
      host_up 60
      on sh -c 'systemctl stop exponetdb-node.service exponetdb-node-helper.socket; rm -rf /usr/lib/exponetdb-node /var/lib/exponetdb-node-update'
      lab sh -c 'umask 077; exec /opt/releases/old/exponetdb-node-helper-1.0.0-e2e-linux-amd64 install \
        --from /opt/releases/old --manifest /opt/releases/old/manifest.json --signature /opt/releases/old/manifest.json.sig' > /dev/null || fail install
      on systemctl start exponetdb-node-helper.socket exponetdb-node.service || fail start
      runs 1.0.0 ;;
    cut-*)
      # cut-<way>-<step>-<number>: the power is cut at this step.
      local rest="${scenario#cut-}" way step number deadline=60
      way="${rest%%-*}"; rest="${rest#*-}"; number="${rest##*-}"; step="${rest%-*}"
      if [ "$way" = back ]; then deadline=4; fi
      host_up "$deadline"
      hold "$step $number"
      case "$step" in
        copied|staged|*write-prepared) (order good || true) & ;;
        *) order good || fail order ;;
      esac
      if [ "$way" = there ]; then
        case "$step-$number" in
          before-write-confirmed-1|write-confirmed-1)
            until_true 30 state_is watching || fail "not switched"
            (confirm good || true) & ;;
          *link-guard*|sync-guard*|*write-confirmed-*)
            until_true 30 state_is watching || fail "not switched"
            confirm good || fail confirm ;;
        esac
      fi
      until_true 40 held || fail "never reached $step"
      power_cut
      case "$way-$step" in
        there-copied|there-staged|there-before-write-prepared) runs 1.0.0; ! record 2> /dev/null || fail "a record" ;;
        there-*write-watching|there-started|there-before-write-confirmed)
          if [ "$step" = before-write-watching ]; then expect abandoned host_restarted 1.0.0; return; fi
          until_true 30 state_is watching || fail "$(record)"
          confirm good || fail confirm; expect confirmed "" 1.1.0 ;;
        there-*write-confirmed|there-*guard) expect confirmed "" 1.1.0 ;;
        there-*) expect abandoned host_restarted 1.0.0 ;;
        back-before-write-returning) expect returned not_confirmed_in_time 1.0.0 ;;
        back-*) expect returned not_confirmed_in_time 1.0.0 ;;
      esac ;;
    *) fail "unknown scenario" ;;
  esac
}

all=(confirmed by-job by-job-unconfirmed by-job-forged guard-stopped from-copied-files unconfirmed agent-crashes helper-crashes agent-unit-broken helper-unit-broken socket-unit-broken return-fails guard-killed restarts-in-the-watch
  guard-killed-in-the-switch settle-fails reload-fails socket-fails helper-keeps-the-lock no-inodes reload-refused helper-hangs umask
  cut-there-copied-1 cut-there-staged-1 cut-there-write-prepared-1 cut-there-write-switching-1 cut-there-stopped-1
  cut-there-link-current-1 cut-there-sync-current-1 cut-there-before-write-watching-1 cut-there-write-watching-1
  cut-there-started-1 cut-there-write-confirmed-1 cut-there-link-guard-1 cut-there-sync-guard-1
  cut-back-before-write-returning-1 cut-back-write-returning-1 cut-back-stopped-return-1 cut-back-link-current-2
  cut-back-sync-current-2 cut-back-before-write-returned-1)
if [ $# -gt 0 ]; then all=("$@"); fi
failed=0
# Four hosts at a time.
for ((i = 0; i < ${#all[@]}; i += 4)); do
  pids=()
  for s in "${all[@]:i:4}"; do
    (
      trap - EXIT
      begin=$SECONDS
      run_scenario "$s"
      echo "ok $s ($((SECONDS - begin)) s)"
      docker rm -f "$prefix-$s" > /dev/null
    ) &
    pids+=($!)
  done
  for p in "${pids[@]}"; do wait "$p" || failed=1; done
done
[ "$failed" -eq 0 ] || exit 1
echo "update lab: ${#all[@]} scenarios passed"
