#!/usr/bin/env bash
# The setup lab: `exponetdb-node-helper setup` and `remove` on containers that are a
# database server with a real systemd and a real PostgreSQL. The programs
# are the end-to-end builds, which can die at a named step; ExponetDB's gateway
# is a stand-in on the same container. A killed process is not a power cut:
# what a disk had not written yet is not lost here.
#
# Usage: agent/node/packaging/setup-lab/run.sh [scenario...]
#        LAB_IMAGE names an existing image; without it the Dockerfile next to
#        this script is built. LAB_PG (16) is the version of PostgreSQL in it.
#        LAB_PARALLEL (4) scenarios run at a time.
set -euo pipefail
self="$(realpath "$0")"
cd "$(dirname "$0")/../.."
export pg="${LAB_PG:-16}"
steps=(record install files user configuration postgres ident-$pg/main hba-$pg/main reload-$pg/main role-$pg/main
  enroll enrolled trust enable start complete)
all=(one-line one-line-refusals fresh check terminal refusals broken-file early held renamed changed enrolling clusters)
for step in "${steps[@]}"; do all+=("cut-$step"); done
all+=(removed remove-refusals remove-kept remove-by-hand remove-enrolling remove-beside remove-restart)
for step in stop stopped record postgres "role-$pg/main" "hba-$pg/main" "ident-$pg/main" "reload-$pg/main" units files data user record-gone programs versions; do
  all+=("remove-cut-$step")
done

if [ "${1:-}" != --one ]; then
  work="$(mktemp -d)"
  prefix="setup-lab-$$"
  cleanup() {
    docker ps -aq --filter "name=^$prefix-" | xargs -r docker rm -f > /dev/null
    rm -rf "$work"
  }
  trap cleanup EXIT
  image="${LAB_IMAGE:-exponetdb-setup-lab}"
  if [ -z "${LAB_IMAGE:-}" ]; then
    bash ../../tooling/ci/pull-images.sh packaging/setup-lab/Dockerfile
    docker build -q --build-arg "PG=$pg" -t "$image" packaging/setup-lab > /dev/null
  fi
  version=1.0.0-e2e
  release="$work/lab/exponetdb-node-$version-linux-amd64"
  mkdir -p "$release/doc"
  for program in exponetdb-node exponetdb-node-helper; do
    CGO_ENABLED=0 go build -tags e2e -trimpath -ldflags "-s -w -X main.version=1.0.0" \
      -o "$release/$program-$version-linux-amd64" "./cmd/$program"
  done
  cp -r packaging/systemd packaging/sysusers.d packaging/tmpfiles.d "$release/"
  echo lab > "$release/doc/node-runbook.md"
  CGO_ENABLED=0 go test -c -o "$work/lab/lab.test" ./packaging/setup-lab
  chmod -R go+rX "$work/lab"
  tar -czf "$release.tar.gz" -C "$work/lab" "${release##*/}"
  SETUP_LAB_PACK="$release" SETUP_LAB_VERSION=$version "$work/lab/lab.test" -test.run '^TestPack$' > /dev/null
  chmod -R go+rX "$work/lab"
  export work prefix image version
  [ $# -gt 0 ] || set -- "${all[@]}"
  if printf '%s\n' "$@" | xargs -P "${LAB_PARALLEL:-4}" -I{} "$self" --one {}; then
    echo "all $# scenarios passed"
  else
    echo "FAILED: see above" >&2
    exit 1
  fi
  exit 0
fi

scenario="$2"
host="$prefix-${scenario//\//-}"
lab="/opt/lab/exponetdb-node-$version-linux-amd64"
fail() { echo "FAILED $scenario: $1" >&2; tail -n 30 "$work/$host.out" >&2 || true; on journalctl --no-pager -n 30 -u 'exponetdb-node*' >&2 || true; exit 1; }
on() { docker exec -i "$host" "$@"; }
until_true() { # seconds command...
  local end=$((SECONDS + $1)); shift
  until "$@" > /dev/null 2>&1; do
    [ "$SECONDS" -lt "$end" ] || return 1
    sleep 0.2
  done
}
sql() { on runuser -u postgres -- psql -XAtq -d postgres -c "$1"; }
setup() { # options...
  docker exec -i -e EXPONETDB_NODE_E2E_CLOCK=synchronized -e EXPONETDB_NODE_HELPER_E2E_FAULTS=/run/lab-fault "$host" \
    "$lab/exponetdb-node-helper-$version-linux-amd64" setup "$@" > "$work/$host.out" 2>&1
}
remove() { # options...; with the unpacked release, as when the installed program is gone already
  docker exec -i -e EXPONETDB_NODE_E2E_CLOCK=synchronized -e EXPONETDB_NODE_HELPER_E2E_FAULTS=/run/lab-fault "$host" \
    "$lab/exponetdb-node-helper-$version-linux-amd64" remove "$@" > "$work/$host.out" 2>&1
}
with_token() { setup --token-file /root/token --yes "$@"; }
says() { grep -qF -- "$1" "$work/$host.out" || fail "it does not say: $1"; }
# Everything a setup could touch: names, owners, modes, links, and contents.
picture() {
  on bash -c 'find /etc /usr/bin /usr/sbin /usr/lib/exponetdb-node /usr/lib/sysusers.d /usr/lib/tmpfiles.d /usr/share/doc/exponetdb-node \
      /var/lib/exponetdb-node* /etc/postgresql -printf "%p %u %g %m %l\n" 2> /dev/null | sort
    # Without the copies that useradd and userdel keep of the files before.
    find /etc -type f ! -name "*-" -print0 | sort -z | xargs -0 sha256sum
    ls -d /var/lib/exponetdb* /run/exponetdb-node 2> /dev/null; systemctl list-units --all --plain --no-legend "exponetdb*"; pgrep -a exponetdb'
  sql "SELECT rolname FROM pg_roles ORDER BY 1"
}
unchanged() { [ "$(picture)" == "$before" ] || { diff <(echo "$before") <(picture) >&2 || true; fail "$1 changed something"; }; }
refuses() { # words options...
  local words="$1"; shift
  if with_token "$@"; then fail "accepted: $words"; fi
  says "$words"
  unchanged "a refusal ($words)"
}
works() {
  [ "$(on systemctl is-active exponetdb-node.service exponetdb-node-helper.socket exponetdb-node-helper.service | sort -u)" == active ] || fail "a unit is not active"
  for unit in multi-user.target.wants/exponetdb-node.service sockets.target.wants/exponetdb-node-helper.socket; do
    on test -e "/etc/systemd/system/$unit" || fail "$unit is not there after a restart"
  done
  [ "$(sql "SELECT count(*) FROM pg_hba_file_rules WHERE 'exponetdb_node' = ANY (user_name)")" == 2 ] || fail "not exactly two rules"
  [ "$(sql "SELECT count(*) FROM pg_ident_file_mappings")" == 1 ] || fail "not exactly one mapping"
  [ "$(sql "SELECT rolsuper AND rolcanlogin AND shobj_description(oid, 'pg_authid') LIKE 'ExponetDB node agent, created by setup %' FROM pg_roles WHERE rolname = 'exponetdb_node'")" == t ] || fail "the role"
  [ "$(on tail -n +4 /etc/postgresql/$pg/main/pg_hba.conf | sha256sum)" == "$hba" ] || fail "the rest of pg_hba.conf changed"
  [ "$(on stat -c '%U:%G %a' /etc/postgresql/$pg/main/pg_hba.conf)" == "postgres:postgres 640" ] || fail "pg_hba.conf changed its owner or mode"
  [ "$(sql 'SELECT pg_postmaster_start_time()')" == "$started" ] || fail "PostgreSQL was restarted"
  [ "$(on stat -c '%U %a' /var/lib/exponetdb-node-setup /var/lib/exponetdb-node-setup/record.json | tr '\n' ' ')" == "root 700 root 600 " ] || fail "the record is not root's alone"
  ! on grep -rqF "$(on cat /root/token)" /var/lib/exponetdb-node-setup /etc /var/log || fail "the token was left behind"
  ! on journalctl --no-pager | grep -qF "$(on cat /root/token)" || fail "the token is in the journal"
  ! grep -qF "$(on cat /root/token)" "$work/$host.out" || fail "the token was shown"
}

docker run -d --name "$host" --privileged --cgroupns=private --tmpfs /run --tmpfs /tmp "$image" > /dev/null
until_true 60 on runuser -u postgres -- psql -Xqc 'SELECT 1' || fail "the host did not start"
docker cp -q "$work/lab" "$host:/opt/lab"
on mkdir -p /etc/systemd/system/exponetdb-node.service.d
on sh -c "printf '[Service]\nEnvironment=EXPONETDB_NODE_E2E_CLOCK=synchronized\n' > /etc/systemd/system/exponetdb-node.service.d/lab.conf"
docker exec -d -e SETUP_LAB_TOKEN=/root/token "$host" /opt/lab/lab.test -test.run '^TestGateway$' -test.timeout 2h
until_true 20 on test -e /root/token || fail "the gateway did not start"
hba="$(on cat /etc/postgresql/$pg/main/pg_hba.conf | sha256sum)"
started="$(sql 'SELECT pg_postmaster_start_time()')"
before="$(picture)"

case "$scenario" in
  one-line*)
    # The line ExponetDB shows, as a person with sudo pastes it: one-line.txt is
    # what packages/nodes makes of a release, held to it by its own test.
    files="$work/$host.files"; mkdir "$files"
    name="exponetdb-node-$version"
    cp "$work/lab/$name-linux-amd64.tar.gz" "$work/lab/$name.manifest.json" "$files/"
    # This build knows no release key: no signature is looked at, only its digest.
    echo unsigned > "$files/$name.manifest.json.sig"
    hex() { sha256sum "$files/$name$1" | cut -d ' ' -f 1; }
    of() { printf "$1%.0s" {1..32}; }
    sed "s/0\.0\.0/$version/g; s/$(of a1)/$(hex -linux-amd64.tar.gz)/; s/$(of a3)/$(hex .manifest.json)/; s/$(of a4)/$(hex .manifest.json.sig)/" \
      packaging/setup-lab/one-line.txt > "$work/$host.line"
    docker cp -q "$files" "$host:/opt/files"
    docker cp -q "$work/$host.line" "$host:/opt/line"
    on chmod -R a+rX /opt/files /opt/line
    on useradd -m -s /bin/bash person
    on sh -c "printf '%s\n' 'person ALL=(ALL) NOPASSWD: ALL' 'Defaults env_keep += \"EXPONETDB_NODE_E2E_CLOCK EXPONETDB_NODE_HELPER_E2E_FAULTS\"' > /etc/sudoers.d/lab; chmod 0440 /etc/sudoers.d/lab"
    on sh -c 'echo 127.0.0.1 github.com >> /etc/hosts'
    docker exec -d -e SETUP_LAB_CA=/usr/local/share/ca-certificates/lab.crt -e SETUP_LAB_FILES=/opt/files -e "SETUP_LAB_VERSION=$version" \
      "$host" /opt/lab/lab.test -test.run '^TestDownloads$' -test.timeout 2h
    until_true 20 on test -s /usr/local/share/ca-certificates/lab.crt || fail "nothing serves the release"
    on update-ca-certificates > /dev/null 2>&1
    before="$(picture)"
    # The keyboard: the token and the answer, each once the line asks for it.
    paste() { # answer; "nothing" leaves the line waiting for the token
      on bash -c "rm -f /run/seen /run/ended; asked() { until grep -qs \"\$1\" /run/seen; do [ ! -e /run/ended ] || exit 0; sleep 0.2; done; sleep 0.5; }
        ([ $1 = nothing ] || { asked 'nrollment token'; cat /root/token; asked 'Type yes'; echo $1; }; until [ -e /run/ended ]; do sleep 0.2; done) |
        { runuser -u person -- env EXPONETDB_NODE_E2E_CLOCK=synchronized EXPONETDB_NODE_HELPER_E2E_FAULTS=/run/lab-fault \
          timeout --foreground 90 script -qec \"\$(cat /opt/line)\" /dev/null | tee /run/seen; touch /run/ended; }" > "$work/$host.out" 2>&1 || true
    }
    tidy() { [ -z "$(on sh -c 'ls -d /root/exponetdb-node.* 2> /dev/null')" ] || fail "the download was left behind"; } ;;&
  one-line)
    paste no
    says "nothing was changed"
    unchanged "a no"
    tidy
    # The setup dies in the middle; the same line goes on. This time without curl.
    on sh -c 'echo "setup role-'"$pg"'/main crash" > /run/lab-fault'
    paste yes
    on test ! -e /run/lab-fault || fail "the step was not reached"
    ! grep -q "Done. The node agent runs" "$work/$host.out" || fail "it did not stop"
    tidy
    on mv /usr/bin/curl /usr/bin/curl.away
    paste yes
    on mv /usr/bin/curl.away /usr/bin/curl
    says "Done. The node agent runs"
    tidy
    works
    paste yes
    says "Nothing to do."
    on /usr/sbin/exponetdb-node-helper remove --yes > "$work/$host.out" 2>&1 || fail "the removal"
    unchanged "the line and the removal together" ;;
  one-line-refusals)
    for file in "$name-linux-amd64.tar.gz" "$name.manifest.json" "$name.manifest.json.sig"; do
      on cp -a "/opt/files/$file" /opt/kept
      on sh -c "echo x >> /opt/files/$file"
      paste yes
      says "Not installed: this download is not the release that ExponetDB named."
      ! grep -q "enrollment token" "$work/$host.out" || fail "it asked for the token all the same"
      unchanged "a changed $file"; tidy
      on rm "/opt/files/$file"
      paste yes
      says "$file could not be downloaded."
      unchanged "a missing $file"; tidy
      on mv /opt/kept "/opt/files/$file"
    done
    # Somebody else answers in the place of GitHub.
    on mv /usr/local/share/ca-certificates/lab.crt /opt/lab.crt
    on update-ca-certificates --fresh > /dev/null 2>&1
    before="$(picture)"
    paste yes
    says "could not be downloaded."
    unchanged "another server"; tidy
    # The terminal is closed while it waits for the token.
    on cp /etc/ssl/certs/ca-certificates.crt /opt/kept
    on sh -c 'cat /opt/lab.crt >> /etc/ssl/certs/ca-certificates.crt'
    paste nothing & pid=$!
    until_true 30 on pgrep -f 'linux-amd64 setup' || fail "the setup did not start"
    on pkill -KILL -x script
    until_true 20 on sh -c '! pgrep -f "linux-amd64 [s]etup"' || fail "the setup goes on without its terminal"
    until_true 5 on sh -c '! ls -d /root/exponetdb-node.*' || fail "the download was left behind"
    kill "$pid" 2> /dev/null || true
    on mv /opt/kept /etc/ssl/certs/ca-certificates.crt
    unchanged "a closed terminal" ;;
  fresh)
    with_token || fail "the setup"
    works
    says 'ends with "active"'
    setup || true # no terminal
    setup --yes --token-file /root/token || fail "the second run"
    says "Nothing to do."
    # After a restart of the host the agent is back without anybody.
    docker restart "$host" > /dev/null
    until_true 60 on systemctl is-active exponetdb-node.service exponetdb-node-helper.socket || fail "not back after a restart"
    # The gateway did not come back with it; the helper sleeps until it has work.
    until_true 30 on sh -c 'journalctl -b -u exponetdb-node -o cat | grep -q "session ended"' || fail "the agent does not say that it is alone"
    if setup --yes --token-file /root/token; then fail "a server without a connection is called fine"; fi
    says "the agent runs, but has no connection to ExponetDB"
    # Nothing says any more what became of the connection: it is not called broken.
    on systemctl stop exponetdb-node-helper.service 2> /dev/null
    on sh -c 'journalctl --rotate && journalctl --vacuum-time=1s' > /dev/null 2>&1; on systemctl kill -s STOP exponetdb-node.service
    on sh -c 'sleep 2; journalctl --rotate && journalctl --vacuum-time=1s' > /dev/null 2>&1
    setup --yes --token-file /root/token || fail "a server whose log is gone is called broken"
    says "The agent runs. Its log does not say" ;;
  check)
    setup --check || fail "a check without a token"
    says "Nothing was changed."
    unchanged "a check"
    setup --check --token-file /root/token || fail "a check with a token"
    says "PostgreSQL $pg/main (port 5432), without a restart"
    unchanged "a check" ;;
  terminal)
    # A person at a terminal: the token is asked for, not shown, and "no" changes nothing.
    command="EXPONETDB_NODE_E2E_CLOCK=synchronized $lab/exponetdb-node-helper-$version-linux-amd64 setup"
    typed() { on bash -c "(sleep 2; cat /root/token; sleep 3; echo $1; sleep ${2:-1}) | script -qec '$command' /dev/null" > "$work/$host.out" 2>&1; }
    typed no || true
    says "nothing was changed"
    ! grep -qF "$(on cat /root/token)" "$work/$host.out" || fail "the token was shown"
    unchanged "a no"
    typed yes 25 || true
    says "Done. The node agent runs"
    works ;;
  refusals)
    on chmod 0666 /root/token # what is refused does not depend on it
    on sh -c 'echo exdbt1.nonsense > /root/other'
    if setup --yes --token-file /root/other; then fail "a wrong token"; fi
    says "no complete enrollment token"
    unchanged "a wrong token"
    refuses "there is no PostgreSQL cluster 99/main here" --cluster 99/main
    f=/etc/postgresql/$pg/main
    edit() { on cp -a "$f/$1" /root/kept; on sh -c "printf '%s\n' '$2' >> $f/$1"; before="$(picture)"; }
    undo() { on cp -a /root/kept "$f/$1"; }
    edit pg_hba.conf 'host all exponetdb_node 10.30.0.0/24 scram-sha-256'; refuses "over the network"; undo pg_hba.conf
    edit pg_hba.conf 'nonsense'; refuses "pg_hba.conf has an error already"; undo pg_hba.conf
    edit pg_ident.conf 'exponetdb somebody postgres'; refuses "for other users already"; undo pg_ident.conf
    sql "CREATE ROLE exponetdb_node"; before="$(picture)"
    refuses "it is not the agent's"; sql "DROP ROLE exponetdb_node"
    on touch /usr/bin/exponetdb-node; before="$(picture)"
    refuses "that this command did not install"; on rm /usr/bin/exponetdb-node
    on sh -c "cd /opt/lab && cp -a . /opt/bad && echo x >> /opt/bad/exponetdb-node-$version-linux-amd64/systemd/exponetdb-node.service"
    before="$(picture)"
    refuses "is not the file the manifest names" --from "/opt/bad/exponetdb-node-$version-linux-amd64"
    on sh -c "mv $f/pg_hba.conf $f/real && ln -s real $f/pg_hba.conf"; before="$(picture)"
    refuses "has to be a plain file"; on mv "$f/real" "$f/pg_hba.conf"
    on install -d -m 0775 /etc/exponetdb-node; before="$(picture)"
    refuses "is writable by group or others"; on rmdir /etc/exponetdb-node
    on useradd -m -s /bin/bash exponetdb-node; before="$(picture)"
    refuses "has a login shell"; on userdel -r exponetdb-node 2> /dev/null
    with_token || fail "the setup after a changed package"
    works ;;
  broken-file)
    # Somebody breaks pg_hba.conf in the very moment: PostgreSQL names the
    # error before it would use the files, and both go back as they were.
    f=/etc/postgresql/$pg/main
    ident="$(on sha256sum "$f/pg_ident.conf")"
    on sh -c "echo 'setup hba-$pg/main hold' > /run/lab-fault"
    with_token & pid=$!
    until_true 30 on grep -q exponetdb_node "$f/pg_ident.conf" || fail "it did not get there"
    on cp -a "$f/pg_hba.conf" /root/kept
    on sh -c "echo nonsense >> $f/pg_hba.conf"
    broken="$(on sha256sum "$f/pg_hba.conf")"
    on rm /run/lab-fault
    if wait "$pid"; then fail "it went on with a broken file"; fi
    says "pg_hba.conf has an error already"
    [ "$(on sha256sum "$f/pg_hba.conf")" == "$broken" ] || fail "pg_hba.conf is not as it was"
    [ "$(on sha256sum "$f/pg_ident.conf")" == "$ident" ] || fail "pg_ident.conf is not as it was"
    [ "$(sql "SELECT count(*) FROM pg_roles WHERE rolname = 'exponetdb_node'")" == 0 ] || fail "a role without its rule"
    on cp -a /root/kept "$f/pg_hba.conf"
    with_token || fail "the setup after the repair"
    works ;;
  early)
    # The role never exists while the old rules are in use.
    on sh -c "printf '%s\n' 'local all postgres peer' 'host all all 127.0.0.1/32 trust' > /etc/postgresql/$pg/main/pg_hba.conf"
    sql 'SELECT pg_reload_conf()' > /dev/null
    hba="$(on cat /etc/postgresql/$pg/main/pg_hba.conf | sha256sum)"
    on sh -c 'while [ ! -e /run/enough ]; do psql -h 127.0.0.1 -U exponetdb_node -d postgres -XAtqc "SELECT 1"; done > /run/got-in 2> /run/kept-out' &
    for step in reload role enroll; do
      on sh -c "echo 'setup $step$([ $step = enroll ] || echo -$pg/main) crash' > /run/lab-fault"
      if with_token; then fail "it did not stop"; fi
      sleep 1
    done
    on touch /run/enough; wait
    [ -z "$(on cat /run/got-in)" ] || fail "the role got in over the network"
    for words in 'does not exist' 'pg_hba.conf rejects'; do on grep -q "$words" /run/kept-out || fail "nothing tried: $words"; done
    # A person makes a user of that name, and corrects the server.
    on userdel exponetdb-node
    on useradd -m -s /bin/bash exponetdb-node
    if with_token; then fail "a user with a login shell"; fi
    says "has a login shell"
    on usermod -s /usr/sbin/nologin exponetdb-node
    on chown -R exponetdb-node: /var/lib/exponetdb-node
    on sed -i 's/"serverId": "srv_./"serverId": "srv_7/' /var/lib/exponetdb-node-setup/record.json
    # The cluster gets another name and its rules are no longer the first.
    kept="$(on sha256sum < <(on cat /var/lib/exponetdb-node-setup/$pg-main-pg_hba.conf))"
    on sed -i '1i local all postgres peer' /etc/postgresql/$pg/main/pg_hba.conf
    with_token || fail "the last run"
    says "The interrupted setup was for the server srv_7"
    says "the user exponetdb-node is there already"
    on grep -q '"user": false' /var/lib/exponetdb-node-setup/record.json || fail "a person's user is called the setup's"
    [ "$(on sha256sum < <(on cat /var/lib/exponetdb-node-setup/$pg-main-pg_hba.conf))" == "$kept" ] || fail "the first copy is gone"
    if setup --yes --token-file /root/token --cluster 99/main; then fail "a cluster it does not look after"; fi
    says "without PostgreSQL 99/main" ;;
  held)
    # A connection opened before the reload still goes by the old rules when it
    # signs in: it must be gone before the role exists.
    on sh -c "printf '%s\n' 'local all postgres peer' 'host all all 127.0.0.1/32 trust' > /etc/postgresql/$pg/main/pg_hba.conf"
    sql "ALTER SYSTEM SET authentication_timeout = '15s'"; sql 'SELECT pg_reload_conf()' > /dev/null
    hba="$(on cat /etc/postgresql/$pg/main/pg_hba.conf | sha256sum)"
    on bash -c 'exec 3<> /dev/tcp/127.0.0.1/5432; touch /run/open
      until [ "$(runuser -u postgres -- psql -XAtqc "SELECT count(*) FROM pg_roles WHERE rolname = '"'exponetdb_node'"'")" = 1 ]; do sleep 0.2; done
      trap "" PIPE; printf "\0\0\0\x2f\0\3\0\0user\0exponetdb_node\0database\0postgres\0\0" >&3; timeout 3 cat <&3 | tr -d "\0"; echo end' > "$work/$host.held" 2> /dev/null &
    until_true 10 on test -e /run/open || fail "no connection"
    with_token || fail "the setup"
    wait
    says "until every connection knows the new rules"
    grep -aq end "$work/$host.held" || fail "the held connection was not tried"
    ! grep -aq server_version "$work/$host.held" || fail "the held connection got in as the role"
    works ;;
  renamed)
    on pg_createcluster $pg two --start > /dev/null
    on sh -c 'echo "setup enroll crash" > /run/lab-fault'
    if with_token; then fail "it did not stop"; fi
    on pg_renamecluster $pg two prod > /dev/null
    with_token --cluster $pg/prod || fail "the second run"
    says "$pg/two, which the interrupted setup had begun with, is gone"
    [ "$(on grep -c '"\(role\|hbaLine\|identLine\)": true' /var/lib/exponetdb-node-setup/record.json)" == 6 ] || fail "the record forgot what the renamed cluster got"
    works ;;
  changed)
    # Everybody may come in over the network, but never as the agent's role.
    f=/etc/postgresql/$pg/main
    on sh -c "printf '%s\n' 'local all postgres peer' 'host all postgres all reject' 'host all,replication all 127.0.0.1/32 trust' > $f/pg_hba.conf"
    sql 'SELECT pg_reload_conf()' > /dev/null
    hba="$(on cat $f/pg_hba.conf | sha256sum)"
    on sh -c 'echo "setup enable crash" > /run/lab-fault'
    if with_token; then fail "it did not stop"; fi
    # The person switches a capability off before the second run.
    on sed -i 's/"disabledCapabilities": \[\]/"disabledCapabilities": ["packages.plan_update@1"]/' /etc/exponetdb-node/config.json
    sql 'DROP ROLE exponetdb_node'
    setup --yes --token-file /dev/null || fail "the second run"
    says "was changed by hand since the interruption and stays as it is"
    on grep -q packages.plan_update@1 /etc/exponetdb-node/config.json || fail "the person's change is gone"
    works
    on grep -q '"role": true' /var/lib/exponetdb-node-setup/record.json || fail "the record does not name the role it made"
    for database in 'dbname=postgres' 'replication=true dbname=postgres'; do
      if on runuser -u nobody -- psql -h 127.0.0.1 -XAtqc 'SELECT 1' "$database user=exponetdb_node" > "$work/$host.net" 2>&1; then fail "the role got in over the network"; fi
      grep -q 'pg_hba.conf rejects' "$work/$host.net" || fail "refused for another reason: $(cat "$work/$host.net")"
    done ;;
  enrolling)
    # The setup is killed while the enrollment waits for an answer; the next
    # one waits for it instead of calling the token used.
    gateway="$(on pgrep -f TestGateway | head -n 1)"
    on kill -STOP "$gateway"
    with_token & pid=$!
    until_true 30 on pgrep -f 'exponetdb-node enroll' || fail "it did not get there"
    on pkill -KILL -f 'linux-amd64 setup' || true
    wait "$pid" && fail "it was not killed"
    on pgrep -f 'exponetdb-node enroll' > /dev/null || fail "the enrollment died, too"
    (sleep 4; on kill -CONT "$gateway") &
    with_token || fail "the second run"
    works ;;
  clusters)
    # One that nobody supports beside it, one with a socket elsewhere.
    on pg_createcluster $pg Prod > /dev/null
    on pg_createcluster $pg two > /dev/null
    on sh -c "echo \"unix_socket_directories = '/run/elsewhere'\" >> /etc/postgresql/$pg/two/postgresql.conf"
    on install -d -o postgres -g postgres /run/elsewhere
    on pg_ctlcluster $pg two start
    on sh -c 'echo "setup files crash" > /run/lab-fault'
    if with_token --cluster $pg/main; then fail "it did not stop"; fi
    setup --check || fail "a check"
    says "$pg/two (not part of the interrupted setup"
    says "$pg/Prod (the agent does not support its name or port)"
    with_token --cluster $pg/two || fail "the second run"
    works
    [ "$(on grep -c '"localName"' /etc/exponetdb-node/config.json)" == 2 ] || fail "not both clusters" ;;
  cut-*)
    on sh -c "echo 'setup ${scenario#cut-} crash' > /run/lab-fault"
    if with_token; then fail "it did not stop"; fi
    on test ! -e /run/lab-fault || fail "the step was not reached"
    case "$scenario" in
      cut-enrolled | cut-trust | cut-enable | cut-start | cut-complete)
        # The token is spent; the node has its identity.
        docker exec -i -e EXPONETDB_NODE_E2E_CLOCK=synchronized "$host" "$lab/exponetdb-node-helper-$version-linux-amd64" \
          setup --yes --token-file /dev/null > "$work/$host.out" 2>&1 || fail "the second run" ;;
      *) with_token || fail "the second run" ;;
    esac
    works ;;
  removed)
    with_token || fail "the setup"
    set_up="$(picture)"
    remove --check || fail "the check"
    says "Its node at ExponetDB: nod_"
    says "drop the role exponetdb_node"
    [ "$(picture)" == "$set_up" ] || fail "a check changed something"
    if remove; then fail "it did not ask"; fi
    remove --yes || fail "the removal"
    says "exponetdb node decommission nod_"
    unchanged "a setup and its removal together"
    [ "$(sql 'SELECT pg_postmaster_start_time()')" == "$started" ] || fail "PostgreSQL was restarted"
    if remove --yes; then fail "there is nothing left to remove"; fi
    says "there is no node agent on this server"
    with_token || fail "a new setup after the removal"
    works ;;
  remove-refusals)
    with_token || fail "the setup"
    set_up="$(picture)"
    stays() { # words
      if remove --yes; then fail "accepted: $1"; fi
      says "$1"
      [ "$(picture)" == "$set_up" ] || { diff <(echo "$set_up") <(picture) >&2 || true; fail "a refusal ($1) changed something"; }
    }
    # Written, but not even in use yet: the next reload would call it.
    f="/etc/postgresql/$pg/main/postgresql.conf"
    on cp -a "$f" /root/kept
    on sh -c "echo \"archive_command = '/usr/bin/exponetdb-node archive %p'\" >> $f"; set_up="$(picture)"
    stays "in its setting archive_command"
    on cp -a /root/kept "$f"
    on systemd-run -q --unit exponetdb-run-lab.service sleep 1000; set_up="$(picture)"
    stays "a backup or restore is running"
    on systemctl stop exponetdb-run-lab.service
    on mkdir -p /var/lib/exponetdb-node-engine/scratch/run_x/base; set_up="$(picture)"
    stays "holds the copy of a database that a restore made"
    on rm -r /var/lib/exponetdb-node-engine/scratch/run_x
    on touch /var/lib/exponetdb-node-helper/tls-install.json; set_up="$(picture)"
    stays "a TLS certificate was interrupted"
    on rm /var/lib/exponetdb-node-helper/tls-install.json
    on mount -t tmpfs none /var/lib/exponetdb-node-engine/reads; set_up="$(picture)"
    stays "a file system is mounted at"
    on umount /var/lib/exponetdb-node-engine/reads
    on chmod 0644 /var/lib/exponetdb-node-setup/record.json; set_up="$(picture)"
    stays "cannot be trusted"
    on chmod 0600 /var/lib/exponetdb-node-setup/record.json
    # A second cluster nobody set up archives through the agent, and is stopped.
    on pg_createcluster "$pg" two > /dev/null
    on sh -c "echo \"archive_command = '/usr/lib/exponetdb-node/current/exponetdb-node archive %p'\" >> /etc/postgresql/$pg/two/postgresql.conf"
    set_up="$(picture)"
    stays "PostgreSQL $pg/two still uses a file of the agent"
    on pg_dropcluster "$pg" two
    # The agent's user puts a pipe where the list of jobs lies.
    on runuser -u exponetdb-node -- sh -c 'cd /var/lib/exponetdb-node/journal && for f in *; do mv "$f" "../$f.kept" && mkfifo "$f"; done'
    if remove --check; then fail "a pipe"; fi
    says "reading does not end"
    on runuser -u exponetdb-node -- sh -c 'cd /var/lib/exponetdb-node/journal && for f in *; do mv "../$f.kept" "$f"; done'
    set_up="$(picture)"
    on sh -c "echo 'nonsense = 1' >> $f"; set_up="$(picture)"
    stays "have an error, so it would not load them again"
    on cp -a /root/kept "$f"
    # A stopped cluster the record does not know has the rules: renamed since.
    on pg_createcluster "$pg" other > /dev/null
    on sh -c "head -n 3 /etc/postgresql/$pg/main/pg_hba.conf >> /etc/postgresql/$pg/other/pg_hba.conf"; set_up="$(picture)"
    stays "$pg/other is not running, and it has the agent's r"
    on pg_dropcluster "$pg" other
    on pg_ctlcluster "$pg" main stop
    if remove --yes; then fail "a stopped cluster"; fi
    says "is not running, and it has the agent's r"
    on pg_ctlcluster "$pg" main start
    remove --yes || fail "the removal" ;;
  remove-kept)
    # What somebody uses, wrote or changed since stays and is named.
    with_token || fail "the setup"
    on runuser -u exponetdb-node -- psql -Xqd postgres -U exponetdb_node -c 'CREATE TABLE kept (id int)'
    on sed -i 's/"disabledCapabilities": \[\]/"disabledCapabilities": ["packages.plan_update@1"]/' /etc/exponetdb-node/config.json
    on mkdir -p /etc/exponetdb-node/repositories "/etc/postgresql/$pg/main/conf.d"
    on touch "/etc/postgresql/$pg/main/conf.d/90-exponetdb.conf" /etc/exponetdb-node/repositories/main.env
    on sh -c 'rm /usr/bin/exponetdb-node && echo mine > /usr/bin/exponetdb-node && echo "# mine" >> /usr/lib/tmpfiles.d/exponetdb-node.conf'
    remove --yes || fail "the removal"
    says "the role exponetdb_node, without its right to sign in"
    says "In each of the databases postgres run: REASSIGN OWNED"
    for file in /etc/exponetdb-node/config.json /etc/exponetdb-node/repositories "/etc/postgresql/$pg/main/conf.d/90-exponetdb.conf" /usr/bin/exponetdb-node /usr/lib/tmpfiles.d/exponetdb-node.conf; do
      says "$file"
      on test -e "$file" || fail "$file is gone"
    done
    [ "$(sql "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'exponetdb_node'")" == f ] || fail "the role"
    [ "$(sql 'SELECT count(*) FROM kept')" == 0 ] || fail "the table"
    ! on id exponetdb-node 2> /dev/null || fail "the user"
    if with_token; then fail "a setup over a person's files"; fi
    says "that this command did not install"
    on rm /etc/exponetdb-node/config.json /usr/bin/exponetdb-node /usr/lib/tmpfiles.d/exponetdb-node.conf
    with_token || fail "a new setup"
    says "gets it back"
    works
    # Now somebody else uses the role: it stays as it is, and so do its rules.
    sql "COMMENT ON ROLE exponetdb_node IS 'ours'"
    remove --yes || fail "the second removal"
    says "which the setup on record did not make"
    says "because the role can still sign in"
    [ "$(sql "SELECT count(*) FROM pg_hba_file_rules WHERE 'exponetdb_node' = ANY (user_name)")" == 2 ] || fail "the rules of a role that can sign in are gone" ;;
  remove-by-hand)
    # An agent without the setup's record: its package goes, the rest is named.
    with_token || fail "the setup"
    on rm -r /var/lib/exponetdb-node-setup
    remove --yes || fail "the removal"
    says "the user exponetdb-node, which the setup on record did not make"
    says "/etc/exponetdb-node/config.json, which a person wrote or changed"
    says "because the role can still sign in"
    on test ! -e /usr/lib/exponetdb-node -a ! -L /usr/sbin/exponetdb-node-helper -a ! -e /var/lib/exponetdb-node || fail "something is left"
    on id exponetdb-node > /dev/null || fail "the user is gone" ;;
  remove-enrolling)
    # The setup was killed and its enrollment lives on.
    gateway="$(on pgrep -f TestGateway | head -n 1)"
    on kill -STOP "$gateway"
    with_token & pid=$!
    until_true 30 on pgrep -f 'exponetdb-node enroll' || fail "it did not get there"
    on pkill -KILL -f 'linux-amd64 setup' || true
    wait "$pid" && fail "it was not killed"
    if remove --yes; then fail "a running enrollment"; fi
    says "an enrollment of this server is still running"
    on kill -CONT "$gateway"
    until_true 30 on sh -c '! pgrep -f "exponetdb-node [e]nroll"' || fail "the enrollment does not end"
    remove --yes || fail "the removal"
    unchanged "an interrupted setup and its removal" ;;
  remove-beside)
    # A group of that name was there, and a cluster that lets nobody in without
    # a password; neither has to do with the agent.
    on groupadd -r exponetdb-node
    on pg_createcluster "$pg" two > /dev/null
    on sh -c "echo 'local all all scram-sha-256' > /etc/postgresql/$pg/two/pg_hba.conf"
    on pg_ctlcluster "$pg" two start
    before="$(picture)"
    on sh -c 'echo "setup install crash" > /run/lab-fault'
    if with_token --cluster "$pg/main"; then fail "it did not stop"; fi
    remove --yes || fail "the removal of an interrupted setup"
    says "Its server at ExponetDB: srv_"
    says "exponetdb node enrollment status srv_"
    unchanged "an interrupted setup and its removal"
    with_token --cluster "$pg/main" || fail "the setup"
    remove --yes || fail "the removal"
    says "PostgreSQL $pg/two as it is"
    says "the group exponetdb-node, which was there before the setup"
    unchanged "a setup and its removal"
    with_token --cluster "$pg/main" || fail "the second setup"
    # Somebody uses the role through a file of their own, and the other cluster the agent.
    on sh -c "cd /etc/postgresql/$pg/main && echo 'local all exponetdb_node peer map=other' > extra.conf && chmod 644 extra.conf && echo 'include extra.conf' >> pg_hba.conf"
    on sh -c "echo \"archive_command = '/usr/bin/exponetdb-node archive %p'\" >> /etc/postgresql/$pg/two/postgresql.conf"
    if remove --yes; then fail "the other cluster calls the agent"; fi
    says "PostgreSQL $pg/two still uses a file of the agent"
    on sed -i '$d' "/etc/postgresql/$pg/two/postgresql.conf"
    remove --yes || fail "the second removal"
    says "extra.conf has rules for it that the setup did not write"
    [ "$(sql "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'exponetdb_node'")" == t ] || fail "the role somebody uses is gone"
    for database in 'dbname=postgres' 'replication=true dbname=postgres'; do
      if on runuser -u nobody -- psql -h 127.0.0.1 -XAtqc 'SELECT 1' "$database user=exponetdb_node" > "$work/$host.net" 2>&1; then fail "the role got in over the network"; fi
      grep -q 'pg_hba.conf rejects' "$work/$host.net" || fail "refused for another reason: $(cat "$work/$host.net")"
    done ;;
  remove-restart)
    # Something breaks while the person thinks about it: the agent goes on.
    with_token || fail "the setup"
    set_up="$(picture)"
    f="/etc/postgresql/$pg/main/postgresql.conf"
    on cp -a "$f" /root/kept
    on sh -c 'echo "remove stopped hold" > /run/lab-fault'
    remove --yes & pid=$!
    until_true 30 on sh -c '! systemctl is-active exponetdb-node.service exponetdb-node-helper.socket' || fail "it did not get there"
    on sh -c "echo 'nonsense = 1' >> $f"; before_break="$(on sha256sum "$f")"
    on rm /run/lab-fault
    if wait "$pid"; then fail "it went on with broken settings"; fi
    says "have an error, so it would not load them again"
    [ "$(on sha256sum "$f")" == "$before_break" ] || fail "a late refusal changed the settings"
    on cp -a /root/kept "$f"
    until_true 30 on systemctl is-active exponetdb-node.service exponetdb-node-helper.socket || fail "the agent was not started again"
    until_true 30 on systemctl is-active exponetdb-node-helper.service || on systemctl start exponetdb-node-helper.service
    [ "$(picture | grep -v '/etc/postgresql\|linux-amd64\|exponetdb-node/journal' | grep -v '^[0-9]* ')" == "$(echo "$set_up" | grep -v '/etc/postgresql\|exponetdb-node/journal' | grep -v '^[0-9]* ')" ] || { diff <(echo "$set_up") <(picture) >&2 || true; fail "a late refusal changed something"; }
    works
    # Killed before its units are gone, a restart of the host brings the agent back.
    on sh -c 'echo "remove units crash" > /run/lab-fault'
    if remove --yes; then fail "it did not stop"; fi
    docker restart "$host" > /dev/null
    until_true 60 on systemctl is-active exponetdb-node.service || fail "the agent is not back"
    until_true 60 on runuser -u postgres -- psql -Xqc 'SELECT 1' || fail "PostgreSQL is not back"
    remove --yes || fail "the second run"
    # Docker writes these anew at a start.
    same() { grep -v '/etc/\(hosts\|hostname\|resolv.conf\)'; }
    [ "$(picture | same)" == "$(same <<< "$before")" ] || { diff <(same <<< "$before") <(picture | same) >&2 || true; fail "something is left"; } ;;
  remove-cut-*)
    with_token || fail "the setup"
    loaded="$(sql 'SELECT pg_conf_load_time()')"
    on sh -c "echo 'remove ${scenario#remove-cut-} crash' > /run/lab-fault"
    if remove --yes; then fail "it did not stop"; fi
    on test ! -e /run/lab-fault || fail "the step was not reached"
    case "$scenario" in
      remove-cut-record | remove-cut-stop | remove-cut-stopped | remove-cut-record-gone | remove-cut-programs | remove-cut-versions) ;;
      *)
        if with_token; then fail "a setup in the middle of a removal"; fi
        says "a removal of the agent from this server was interrupted" ;;
    esac
    if [ "$scenario" = remove-cut-user ]; then on sh -c 'mkdir -p /var/lib/exponetdb-node/journal.removed && echo half > /var/lib/exponetdb-node/journal.removed/x'; fi
    remove --yes || fail "the second run"
    unchanged "a setup and an interrupted removal"
    [ "$(sql 'SELECT pg_conf_load_time()')" != "$loaded" ] || fail "PostgreSQL still goes by the old rules"
    with_token || fail "a new setup"
    works ;;
  *) fail "no such scenario" ;;
esac
docker rm -f "$host" > /dev/null
echo "ok $scenario"
