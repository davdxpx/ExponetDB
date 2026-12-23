#!/usr/bin/env bash
# The setup lab: `exponetdb-node-helper setup` on containers that are a
# database server with a real systemd and a real PostgreSQL 16. The programs
# are the end-to-end builds, which can die at a named step; ExponetDB's gateway
# is a stand-in on the same container. A killed process is not a power cut:
# what a disk had not written yet is not lost here.
#
# Usage: agent/node/packaging/setup-lab/run.sh [scenario...]
#        LAB_IMAGE names an existing image; without it the Dockerfile next to
#        this script is built. LAB_PARALLEL (4) scenarios run at a time.
set -euo pipefail
self="$(realpath "$0")"
cd "$(dirname "$0")/../.."
steps=(record install files user configuration postgres ident-16/main hba-16/main reload-16/main role-16/main
  enroll enrolled trust enable start complete)
all=(fresh check terminal refusals broken-file early held renamed changed enrolling clusters)
for step in "${steps[@]}"; do all+=("cut-$step"); done

if [ "${1:-}" != --one ]; then
  work="$(mktemp -d)"
  prefix="setup-lab-$$"
  cleanup() {
    docker ps -aq --filter "name=^$prefix-" | xargs -r docker rm -f > /dev/null
    rm -rf "$work"
  }
  trap cleanup EXIT
  image="${LAB_IMAGE:-exponetdb-setup-lab}"
  if [ -z "${LAB_IMAGE:-}" ]; then docker build -q -t "$image" packaging/setup-lab > /dev/null; fi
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
with_token() { setup --token-file /root/token --yes "$@"; }
says() { grep -qF -- "$1" "$work/$host.out" || fail "it does not say: $1"; }
# Everything a setup could touch: names, owners, modes, links, and contents.
picture() {
  on bash -c 'find /etc /usr/bin /usr/sbin /usr/lib/exponetdb-node /usr/lib/sysusers.d /usr/lib/tmpfiles.d /usr/share/doc/exponetdb-node \
      /var/lib/exponetdb-node* /etc/postgresql -printf "%p %u %g %m %l\n" 2> /dev/null | sort
    find /etc -type f -print0 | sort -z | xargs -0 sha256sum'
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
  [ "$(on tail -n +4 /etc/postgresql/16/main/pg_hba.conf | sha256sum)" == "$hba" ] || fail "the rest of pg_hba.conf changed"
  [ "$(on stat -c '%U:%G %a' /etc/postgresql/16/main/pg_hba.conf)" == "postgres:postgres 640" ] || fail "pg_hba.conf changed its owner or mode"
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
hba="$(on cat /etc/postgresql/16/main/pg_hba.conf | sha256sum)"
started="$(sql 'SELECT pg_postmaster_start_time()')"
before="$(picture)"

case "$scenario" in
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
    says "PostgreSQL 16/main (port 5432), without a restart"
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
    refuses "there is no PostgreSQL cluster 17/main here" --cluster 17/main
    f=/etc/postgresql/16/main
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
    f=/etc/postgresql/16/main
    ident="$(on sha256sum "$f/pg_ident.conf")"
    on sh -c 'echo "setup hba-16/main hold" > /run/lab-fault'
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
    on sh -c "printf '%s\n' 'local all postgres peer' 'host all all 127.0.0.1/32 trust' > /etc/postgresql/16/main/pg_hba.conf"
    sql 'SELECT pg_reload_conf()' > /dev/null
    hba="$(on cat /etc/postgresql/16/main/pg_hba.conf | sha256sum)"
    on sh -c 'while [ ! -e /run/enough ]; do psql -h 127.0.0.1 -U exponetdb_node -d postgres -XAtqc "SELECT 1"; done > /run/got-in 2> /run/kept-out' &
    for step in reload role enroll; do
      on sh -c "echo 'setup $step$([ $step = enroll ] || echo -16/main) crash' > /run/lab-fault"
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
    kept="$(on sha256sum < <(on cat /var/lib/exponetdb-node-setup/16-main-pg_hba.conf))"
    on sed -i '1i local all postgres peer' /etc/postgresql/16/main/pg_hba.conf
    with_token || fail "the last run"
    says "The interrupted setup was for the server srv_7"
    says "the user exponetdb-node is there already"
    on grep -q '"user": false' /var/lib/exponetdb-node-setup/record.json || fail "a person's user is called the setup's"
    [ "$(on sha256sum < <(on cat /var/lib/exponetdb-node-setup/16-main-pg_hba.conf))" == "$kept" ] || fail "the first copy is gone"
    if setup --yes --token-file /root/token --cluster 17/main; then fail "a cluster it does not look after"; fi
    says "without PostgreSQL 17/main" ;;
  held)
    # A connection opened before the reload still goes by the old rules when it
    # signs in: it must be gone before the role exists.
    on sh -c "printf '%s\n' 'local all postgres peer' 'host all all 127.0.0.1/32 trust' > /etc/postgresql/16/main/pg_hba.conf"
    sql "ALTER SYSTEM SET authentication_timeout = '15s'"; sql 'SELECT pg_reload_conf()' > /dev/null
    hba="$(on cat /etc/postgresql/16/main/pg_hba.conf | sha256sum)"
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
    on pg_createcluster 16 two --start > /dev/null
    on sh -c 'echo "setup enroll crash" > /run/lab-fault'
    if with_token; then fail "it did not stop"; fi
    on pg_renamecluster 16 two prod > /dev/null
    with_token --cluster 16/prod || fail "the second run"
    says "16/two, which the interrupted setup had begun with, is gone"
    [ "$(on grep -c '"\(role\|hbaLine\|identLine\)": true' /var/lib/exponetdb-node-setup/record.json)" == 6 ] || fail "the record forgot what the renamed cluster got"
    works ;;
  changed)
    # Everybody may come in over the network, but never as the agent's role.
    f=/etc/postgresql/16/main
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
    on pg_createcluster 16 Prod > /dev/null
    on pg_createcluster 16 two > /dev/null
    on sh -c "echo \"unix_socket_directories = '/run/elsewhere'\" >> /etc/postgresql/16/two/postgresql.conf"
    on install -d -o postgres -g postgres /run/elsewhere
    on pg_ctlcluster 16 two start
    on sh -c 'echo "setup files crash" > /run/lab-fault'
    if with_token --cluster 16/main; then fail "it did not stop"; fi
    setup --check || fail "a check"
    says "16/two (not part of the interrupted setup"
    says "16/Prod (the agent does not support its name or port)"
    with_token --cluster 16/two || fail "the second run"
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
  *) fail "no such scenario" ;;
esac
docker rm -f "$host" > /dev/null
echo "ok $scenario"
