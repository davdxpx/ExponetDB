# Your first verified backup

| | |
|---|---|
| For | someone who finished [Getting started](./getting-started.md) and wants to see a backup that is proven, not only made |
| You get | a second PostgreSQL server with the ExponetDB node agent, one full backup of it, and a drill that restored that backup and counted what came back |
| You need | the lab of Getting started still running, the terminal in the same private directory, about 2 GB more free disk |
| License | as in Getting started: development use only |

A backup counts here only after it was **restored and counted**. Checking its
files is a step on the way, not the proof.

The lab's own databases cannot be backed up: ExponetDB backs up through an agent
on the database host, and that host must run systemd. So this guide starts one
more container that behaves like a small Ubuntu server, `app-01`. What a
container cannot show: a reboot of a real machine, a slow disk, and a backup
kept **away** from the server. Here the backup lies on the server itself, so it
is lost together with it; ExponetDB says so at the end.

Blocks that begin with `docker exec -i app-01` run on the database server as
root. On a server of your own you would run their content there.

| Step | About |
|---|---|
| 1. A server with a database | 3 minutes, mostly waiting |
| 2. The first full backup | 1 minute |
| 3. Connect the server | 5 minutes |
| 4. Install the agent | 5 minutes, mostly waiting |
| 5. Restore and count | 4 minutes |

## 1. A server with a database

```sh
cd ~/first-database
docker build -t exponetdb-practice-host - <<'EOF'
FROM ubuntu:24.04
RUN apt-get update -qq && apt-get install -y -qq systemd systemd-sysv dbus sudo openssl postgresql-16 pgbackrest
RUN systemctl mask getty@tty1.service systemd-sysctl.service systemd-modules-load.service systemd-udevd.service systemd-udev-trigger.service
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
EOF
docker run -d --name app-01 --hostname app-01 --privileged --cgroupns private \
  --tmpfs /run --tmpfs /tmp --network exdb-lab-demo \
  --network-alias app-01.demo.exdb-lab.test exponetdb-practice-host
sleep 10
```

(`--privileged` gives this container wide rights on your machine. systemd needs
them; use it for this exercise only. The `mask` line keeps it away from your
machine's console and kernel settings.)

Give PostgreSQL a certificate, let it archive its write-ahead log through
pgBackRest, and create a database with something to count:

```sh
docker exec -i app-01 bash -eu <<'HOST'
[ ! -e /root/ca.key ] || { echo 'already set up: docker rm -f app-01 and start step 1 again'; exit 1; }
cd /etc/postgresql/16/main
name=app-01.demo.exdb-lab.test
openssl req -x509 -newkey rsa:2048 -nodes -days 825 -subj "/CN=example CA" \
  -addext basicConstraints=critical,CA:TRUE -keyout /root/ca.key -out /root/ca.crt 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=$name" -keyout server.key -out /root/server.csr 2>/dev/null
openssl x509 -req -in /root/server.csr -CA /root/ca.crt -CAkey /root/ca.key -CAcreateserial \
  -days 365 -extfile <(echo "subjectAltName=DNS:$name") -out server.crt 2>/dev/null
chown postgres:postgres server.key server.crt
chmod 600 server.key
cat > conf.d/10-server.conf <<'CONF'
listen_addresses = '*'
ssl_cert_file = '/etc/postgresql/16/main/server.crt'
ssl_key_file = '/etc/postgresql/16/main/server.key'
archive_mode = on
archive_command = 'pgbackrest --stanza=main archive-push %p'
CONF
echo 'hostssl all all 172.16.0.0/12 scram-sha-256' >> pg_hba.conf

cat > /etc/pgbackrest.conf <<CONF
[global]
repo1-path=/var/lib/pgbackrest
repo1-cipher-type=aes-256-cbc
repo1-cipher-pass=$(openssl rand -hex 32)
repo1-retention-full=2
start-fast=y
[main]
pg1-path=/var/lib/postgresql/16/main
CONF
chown root:postgres /etc/pgbackrest.conf
chmod 640 /etc/pgbackrest.conf

systemctl restart postgresql@16-main
runuser -u postgres -- psql -qX -v ON_ERROR_STOP=1 <<'SQL'
CREATE DATABASE app;
\connect app
CREATE TABLE public.customers (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL);
INSERT INTO public.customers (name) VALUES ('Ada'), ('Grace');
SQL
HOST
```

Docker mostly gives its networks addresses in `172.16.0.0/12`. If
`docker network inspect exdb-lab-demo` shows another range, put that one into the
`hostssl` line.

`repo1-cipher-pass` encrypts the backups. On a server of your own, keep a copy
of it somewhere else: without it no backup can be read.

## 2. The first full backup

```sh
docker exec -i -u postgres app-01 bash -eu <<'HOST'
cd /tmp
pgbackrest --stanza=main stanza-create
pgbackrest --stanza=main check
pgbackrest --stanza=main --type=full backup
pgbackrest info
HOST
```

The last lines show one `full backup` and `status: ok`. So far it is only a
claim of the program that made it.

## 3. Connect the server

Sign in again, now with the permissions for backups and restores. On the page
tick **Production targets**, its confirmation and every permission, as before:

```sh
exponetdb login --preset admin --scope backups.run,restore.plan,restore.execute
```

Confirmations work as in Getting started: a link, a code, your passkey. Register
the machine and the PostgreSQL server on it, and say that it is not production:

```sh
exponetdb server create app-01 --apply
SERVER=$(exponetdb server list | awk '$2 == "app-01" { print $1 }'); echo "$SERVER"
{
  echo 'displayName: app-01'
  echo "serverId: $SERVER"
  echo 'caBundle: |'
  docker exec app-01 cat /root/ca.crt | sed 's/^/  /'
  echo 'endpoints:'
  echo '  - kind: private'
  echo '    host: app-01.demo.exdb-lab.test'
  echo '    port: 5432'
  echo '    tlsServerName: app-01.demo.exdb-lab.test'
  echo '    label: direct'
} > app-01.yaml
exponetdb cluster register --file app-01.yaml --apply
CLUSTER=$(exponetdb cluster list | awk '$2 == "app-01" { print $1 }'); echo "$CLUSTER"
exponetdb cluster declare-tier "$CLUSTER" --tier nonprod --apply --yes
```

One role is enough here, the one that looks. Create it, hand over its password
in the form that opens, and confirm the server:

```sh
exponetdb cluster bootstrap-sql "$CLUSTER" --roles observer --file observer.sql
openssl rand -hex 16 > observer.password
echo "ALTER ROLE exponetdb_observer PASSWORD '$(exponetdb secrets scram-verifier --stdin --stdout < observer.password)';" >> observer.sql
docker exec -i -u postgres app-01 psql -qX -v ON_ERROR_STOP=1 < observer.sql
echo "observer: $(cat observer.password)"
exponetdb cluster credential submit "$CLUSTER" observer
exponetdb cluster confirm "$CLUSTER" --apply
rm observer.password observer.sql
```

## 4. Install the agent

Build the agent's package from your checkout, in a container that has the right
Go version. If you cloned ExponetDB somewhere else than into your home directory,
change `~/ExponetDB`. (A release that carries package files saves you this block:
[node runbook §2](./12-operations/node-runbook.md#2-install).)

```sh
VERSION=$(cat ~/ExponetDB/agent/node/VERSION)
GO=$(sed -n 's/^go //p' ~/ExponetDB/agent/node/go.mod)
docker rm -f agent-build 2>/dev/null
rm -rf ~/first-database/agent
docker exec app-01 rm -rf /root/agent
docker run -d --name agent-build "golang:$GO-bookworm" sleep 3600
docker exec agent-build mkdir /src
docker cp ~/ExponetDB/.git agent-build:/src/.git
docker exec agent-build bash -euc 'git config --global safe.directory /src; cd /src; git reset -q --hard; bash agent/node/packaging/build.sh "" /out'
docker cp agent-build:/out/release ~/first-database/agent
docker rm -f agent-build
docker cp ~/first-database/agent app-01:/root/agent
```

Install it and tell it which PostgreSQL it looks after:

```sh
docker exec -i app-01 bash -eu -s "$VERSION" <<'HOST'
cd /root/agent
arch=$(dpkg --print-architecture)
sha256sum -c "exponetdb-node-$1.SHA256SUMS" --ignore-missing
tar -xzf "exponetdb-node-$1-linux-$arch.tar.gz" --no-same-owner
cd "exponetdb-node-$1-linux-$arch"
install -m 0755 "exponetdb-node-$1-linux-$arch" /usr/bin/exponetdb-node
install -m 0755 "exponetdb-node-helper-$1-linux-$arch" /usr/sbin/exponetdb-node-helper
install -m 0644 sysusers.d/exponetdb-node.conf /usr/lib/sysusers.d/
systemd-sysusers
install -m 0644 tmpfiles.d/*.conf /usr/lib/tmpfiles.d/
systemd-tmpfiles --create exponetdb-node.conf exponetdb-node-engine.conf
install -m 0644 systemd/* /etc/systemd/system/
systemctl daemon-reload

install -d -m 0755 /etc/exponetdb-node
cat > /etc/exponetdb-node/config.json <<'JSON'
{
  "schema": "exponetdb.node-config/v1",
  "stateDirectory": "/var/lib/exponetdb-node",
  "helperSocket": "/run/exponetdb-node/helper.sock",
  "agentUser": "exponetdb-node",
  "disabledCapabilities": [],
  "instances": [{
    "localName": "16/main",
    "unit": "postgresql@16-main.service",
    "port": 5432,
    "socketDirectory": "/var/run/postgresql",
    "dataDirectory": "/var/lib/postgresql/16/main",
    "configFile": "/etc/postgresql/16/main/postgresql.conf",
    "hbaFile": "/etc/postgresql/16/main/pg_hba.conf",
    "managedInclude": "/etc/postgresql/16/main/conf.d/90-exponetdb.conf",
    "tlsCertificateFile": "/etc/postgresql/16/main/server.crt",
    "tlsKeyFile": "/etc/postgresql/16/main/server.key"
  }]
}
JSON
chmod 0644 /etc/exponetdb-node/config.json

cd /etc/postgresql/16/main
echo 'exponetdb exponetdb-node exponetdb_node' >> pg_ident.conf
sed -i '1i local all,replication exponetdb_node peer map=exponetdb\nhost all,replication exponetdb_node all reject' pg_hba.conf
systemctl reload postgresql@16-main
runuser -u postgres -- psql -qXc 'CREATE ROLE exponetdb_node SUPERUSER LOGIN'
HOST
```

The agent's PostgreSQL role is a superuser, but it can only sign in on the
server itself, through the local socket.

Now enroll it. The token is a secret that works once, for 30 minutes (two
confirmations: one to create it, one to reveal it). The first command prints
what to do on a server of your own; here the rest of the block does it by hand:

```sh
exponetdb node enrollment create "$SERVER" --token-file node.token
JOB_KEY=$(exponetdb node enrollment instructions node.token --json | grep -o '"fingerprint": "[^"]*"' | cut -d '"' -f 4); echo "$JOB_KEY"
docker exec -i app-01 bash -c 'umask 077; cat > /root/node.token' < node.token
rm node.token
docker exec -i app-01 bash -eu -s "$JOB_KEY" <<'HOST'
cd /
sudo -u exponetdb-node exponetdb-node enroll --config /etc/exponetdb-node/config.json --token-file - < /root/node.token
rm /root/node.token
exponetdb-node-helper trust --agent-state /var/lib/exponetdb-node --expect-key "$1"
systemctl enable --now exponetdb-node-helper.socket exponetdb-node.service
HOST
exponetdb node enrollment status "$SERVER" --wait
```

The last command ends with `active`. Hand the server to the agent. This is for
good: the server never becomes one without an agent again.

```sh
exponetdb cluster adopt-agent "$CLUSTER" --one-way --apply
```

If it says `cluster_unmapped`, the agent has not reported its PostgreSQL yet:
wait half a minute and repeat it.

## 5. Restore and count

Tell ExponetDB where the backups are. It only reads there and changes nothing.
The path has no slash at the front:

```sh
cat > repository.json <<'JSON'
{
  "layer": "l1_physical",
  "engine": "pgbackrest",
  "provider": "posix",
  "cipher": "aes-256-cbc",
  "location": {
    "endpointHost": null, "region": null, "bucket": null,
    "prefix": "var/lib/pgbackrest", "stanza": "main", "repoIndex": 1
  }
}
JSON
exponetdb backup adopt "$CLUSTER" --file repository.json --apply
exponetdb backup refresh "$CLUSTER"
REPOSITORY=$(exponetdb backup list "$CLUSTER" --json | grep -o 'bkr_[0-9A-Z]*' | head -n 1)
BACKUP=$(exponetdb backup list "$CLUSTER" --json | grep -o 'bkp_[0-9A-Z]*' | head -n 1)
echo "$REPOSITORY $BACKUP"
```

First check the backup's files, then run the drill. It restores the backup into
an empty directory on `app-01`, starts a second PostgreSQL from it, counts every
table and removes it again. Your database is not touched:

```sh
exponetdb backup verify "$CLUSTER" "$BACKUP"
exponetdb drill plan "$CLUSTER" --repository "$REPOSITORY" --selection latest --apply
exponetdb drill list "$CLUSTER"
exponetdb backup list "$CLUSTER"
```

You have your first verified backup when `drill list` says

```text
OUTCOME:    passed
TABLES:     1
ROWS:       2
```

and `backup list` says `FILES CHECKED: passed` and `RESTORED: counted` for the
backup. (In a wide terminal the same words stand in columns.) One table and
two rows are what step 1 put in. ExponetDB counts; it does not compare what the
rows say.

`backup list` still says `unprotected` at the top, and it is right. The lines
above the table (`Last physical backup checked: none that counts`, `WAL window:
none`) speak only of backups that lie away from the server; the table shows
yours. The reasons:

| Reason | Meaning |
|---|---|
| `not_off_host` | the only backup lies on the server it should save |
| `checked_not_off_host`, `no_verified_backup`, `rpo_unknown` | the check of your backup passed, but a backup on the server itself does not count |
| `offline_key_unconfirmed` | nobody has stated yet that a copy of the encryption key exists elsewhere |
| `engine_advisory` | Ubuntu 24.04 brings an old pgBackRest; use the one of the PostgreSQL project's package source |
| `drill_cadence_missing` | the drill passed; nobody has said yet how often drills must run (`exponetdb backup policy set "$CLUSTER" --file policy.json`) |

## When something is wrong

| You see | What to do |
|---|---|
| the credential ends `failed` with a connection error | `docker exec app-01 systemctl status postgresql@16-main`; does the `hostssl` line cover the lab's network (`docker network inspect exdb-lab-demo`)? |
| `node enrollment status` does not become `active` | `docker exec app-01 journalctl -u exponetdb-node -n 20` |
| jobs are refused because of the clock | the clock of your machine is not synchronized: `timedatectl` |
| `FEATURE_NOT_ACTIVATED` | the lab is older than this guide: `docker rm -f app-01`, `exponetdb dev destroy --lab demo --yes`, then start again with [Getting started](./getting-started.md) |
| the drill ends `verification failed` | `exponetdb restore list "$CLUSTER"` names the check that failed. A backup without any table fails on purpose: nothing was counted |

## What next

- **On a real server** (production use, which needs a permission first:
  [license](../LICENSE), sections 1.11 and 5): the [node runbook](./12-operations/node-runbook.md), then
  [adoption](./09-backups-and-restore/adoption.md) with a repository in object
  storage at another place. An installation leaves backup runs and drills off
  until its operator switches them on
  ([adoption §5](./09-backups-and-restore/adoption.md#5-activation)).
- **Set up a timer on the database server** (systemd or cron) that starts the
  backups. ExponetDB never starts or deletes one by itself; the times and the
  retention in a backup policy are only notes.
- **When the worst has happened:** [recovery from
  backup](./12-operations/backup-runbooks.md#3-rb-08-recovery-from-backup).

Remove the server of this guide, then the lab as in Getting started:

(ExponetDB keeps listing `app-01` until the lab is destroyed. The second line also
removes the Go image that step 4 downloaded; leave it out if you use that image
elsewhere.)

```sh
docker rm -f app-01
docker image rm exponetdb-practice-host "golang:$(sed -n 's/^go //p' ~/ExponetDB/agent/node/go.mod)-bookworm"
rm -rf ~/first-database/agent ~/first-database/app-01.yaml ~/first-database/repository.json
```
