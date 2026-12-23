# Getting started: your first database in 20 minutes

| | |
|---|---|
| For | someone who has never seen ExponetDB and wants to try it on their own machine |
| You get | a complete local ExponetDB and one PostgreSQL database connected to it: its health, its tables, its history in the Web App and the CLI |
| You need | Linux (or Ubuntu on WSL), Docker that you may use without `sudo`, `git`, `curl`, `openssl`, `unzip` and `xz-utils`, about 4 GB of free disk, a desktop browser and an authenticator app (on a phone or in a password manager). The browser must be able to create a passkey: Windows Hello, Touch ID, a phone, a security key or a password manager |
| License | the [license](../LICENSE) allows running it for development use only (section 1.12): on your own machine, for a limited time, with made-up data, to work on a public fork or a contribution. To evaluate it for your own purposes, ask for an evaluation permission first (section 5.5) |

Everything here is disposable: the databases run in containers on your
machine, only `localhost` can reach the Web App, and the last section removes
them. Copy the commands in order into **one** terminal; later steps use
variables that earlier ones set.

| Step | About |
|---|---|
| 1. Install the command line | 3 minutes |
| 2. Start ExponetDB | 3 minutes, mostly waiting |
| 3. Your account | 4 minutes |
| 4. A place for the database | 1 minute |
| 5. Connect the server | 6 minutes |
| 6. Connect the database | 1 minute |

## 1. Install the command line

ExponetDB needs Node.js 24 to run its command line and Bun 1.4.4 to build it.
Skip what `node --version` and `bun --version` already show.

```sh
mkdir -p ~/.local
curl -fsSL https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.xz | tar -xJ -C ~/.local --strip-components=1
curl -fsSL https://bun.sh/install | bash -s bun-v1.4.4
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
```

(On an ARM machine write `arm64` instead of `x64`.) Then build and install the
`exponetdb` command. If you have cloned the repository already, skip the first
line and run `git pull` in it:

```sh
git clone https://github.com/davdxpx/ExponetDB
cd ExponetDB
bun install --frozen-lockfile
bun run --cwd apps/cli pack
npm install --global --offline --prefix ~/.local ./apps/cli/dist/artifacts/exponetdb-cli-*.tgz
exponetdb --version
```

## 2. Start ExponetDB

Stay in the `ExponetDB` directory. The first start builds an image, which takes
one to five minutes depending on your connection:

```sh
exponetdb dev up --lab demo
exponetdb profile add demo --server http://localhost:8480 --use
```

After the build messages a summary follows. `ready` in its first line means it
runs. Its `Next` lines are for people who know their way around; follow this
guide instead. You now have ExponetDB itself and two
empty PostgreSQL 17 servers, called `staging` and `production`. This guide uses
`staging`.

## 3. Your account

```sh
exponetdb dev owner --lab demo --email you@example.test --open
```

A browser window opens. If none does, open the link that is in the file the
command names. The page asks for three things, and all three are required:

1. a **passkey**,
2. a **password** of at least 14 characters,
3. a code from your **authenticator app**, after you scanned the QR code.

Store the recovery codes, tick that you have stored them and press
**Continue**. Your account page opens, and nothing is left to do there. Go back
to the terminal and sign the command line in:

```sh
exponetdb login --preset admin
```

On the page that opens:

1. Tick **Production targets**, then **I allow access to production**, which
   appears below it. It is needed although you connect a test database:
   ExponetDB treats a server as production until you have said that it is not
   (step 5).
2. Tick every permission in the list.
3. Press **Authorize ExponetDB CLI**. If the page asks for your passkey, confirm
   with it. It asks whenever your last confirmation is more than a few minutes
   old, here and in step 5.

The terminal says `Signed in to http://localhost:8480`.

## 4. A place for the database

A database belongs to a product, a project and an environment. Its full name
will be `shop/platform/staging`.

```sh
exponetdb product create shop --name Shop --apply
exponetdb environment create shop staging --name Staging --tier nonprod --apply
exponetdb project create shop platform --name Platform --apply
exponetdb project update shop/platform --execution-role migrator=app_migrator --apply
```

Each command says `Succeeded (applied and verified)`. The last one names
the database role that will own your tables.

Now create the database, with one table and two rows in it. `app_migrator` will
own the tables that migrations create,
`app_user` stands for your application and is used by the first
migration later. This is the only step you do as
the administrator of the PostgreSQL server; ExponetDB never gets that access:

```sh
exponetdb dev sql staging --lab demo <<'SQL'
CREATE ROLE app_migrator NOLOGIN;
CREATE ROLE app_user NOLOGIN;
CREATE DATABASE app;
\connect app
GRANT CREATE, USAGE ON SCHEMA public TO app_migrator;
CREATE TABLE public.customers (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL);
INSERT INTO public.customers (name) VALUES ('Ada'), ('Grace');
SQL
```

It prints nothing when everything worked.

## 5. Connect the server

Some commands of this step print a link and then **wait for you**. The command
goes on by itself once you are done in the browser. There are two kinds:

- **A confirmation** (three times): the page shows what you are about to
  confirm. Type the code from the terminal into the field at the bottom.
- **A password form** (four times): paste the password twice and save.

Work in a new private directory, because passwords will lie in it:

```sh
mkdir -m 700 ~/first-database && cd ~/first-database
{
  echo 'displayName: my first server'
  echo 'caBundle: |'
  sed 's/^/  /' ~/.config/exponetdb/labs/demo/tls/staging-ca.crt
  echo 'endpoints:'
  echo '  - kind: private'
  echo '    host: staging.demo.exdb-lab.test'
  echo '    port: 5432'
  echo '    tlsServerName: staging.demo.exdb-lab.test'
  echo '    label: direct'
} > cluster.yaml
```

Register the server (confirmation 1), look up its id, and say that it is not
production (confirmation 2):

```sh
exponetdb cluster register --file cluster.yaml --apply
CLUSTER=$(exponetdb cluster list --json | grep -o 'cls_[0-9A-Z]*' | head -n 1); echo "$CLUSTER"
exponetdb cluster declare-tier "$CLUSTER" --tier nonprod --apply --yes
```

The second summary still says `Tier: prod`: that is the tier the server had
before this change.

ExponetDB signs in with roles of its own, each with only the rights it needs.
Let it write the SQL that creates them, read it if you like, and run it:

```sh
exponetdb cluster bootstrap-sql "$CLUSTER" --database app --project shop/platform --file roles.sql
exponetdb dev sql staging --lab demo --file roles.sql
```

Give four of the roles a password. The database gets only a verifier, never the
password itself:

```sh
for role in observer migrator reader verifier; do
  openssl rand -hex 16 > "$role.password"
  echo "ALTER ROLE exponetdb_$role PASSWORD '$(exponetdb secrets scram-verifier --stdin --stdout < "$role.password")';"
done > passwords.sql
exponetdb dev sql staging --lab demo --file passwords.sql
```

Hand the password of the first role, `observer`, to ExponetDB. The terminal
shows it and opens the form. Paste it twice and save; within about 30 seconds the terminal says
`State: active`:

```sh
echo "observer: $(cat observer.password)"
exponetdb cluster credential submit "$CLUSTER" observer
```

Now ExponetDB can look at the server. Confirm that it is the right one
(confirmation 3):

```sh
exponetdb cluster confirm "$CLUSTER" --apply
```

Hand over the other three passwords the same way. The next form opens when the
one before is `active`:

```sh
for role in migrator reader verifier; do
  echo "$role: $(cat "$role.password")"
  exponetdb cluster credential submit "$CLUSTER" "$role"
done
```

ExponetDB keeps the passwords encrypted; delete your copies:

```sh
rm *.password passwords.sql
```

## 6. Connect the database

```sh
exponetdb cluster database register "$CLUSTER" app --apply
exponetdb target register --project shop/platform --environment staging --database app --cluster "$CLUSTER" --apply
```

That is it. Look at your database:

```sh
exponetdb target show shop/platform/staging
exponetdb schema search shop/platform/staging customers
```

`State: active` means connected. `Health` may say `unknown` until the first
measurement, which comes within a minute, then it says `healthy`. In the Web App it is
at <http://localhost:8480/t/shop/platform/staging>.

## When something is wrong

| You see | What to do |
|---|---|
| `Docker is not installed` or `The local Docker daemon is not reachable` | start Docker; `docker ps` must work without `sudo` |
| `TIER_NOT_PERMITTED` | **Production targets** was not ticked in step 3: run `exponetdb login --preset admin` again |
| the button **Authorize ExponetDB CLI** stays gray | the reason stands below it, mostly the second production checkbox |
| `The directory … is writable by others` | work in the directory made with `mkdir -m 700` |
| a command seems to hang | scroll up: it shows a link and a code and waits for your confirmation |
| the credential ends `failed` with `authentication_failed` | the password in the form is not the one in the database: run the loop of step 5 again and submit the new one |
| `REGISTRY_CONFLICT` with `observer_credential_missing` | the `observer` password is not `active` yet |
| the setup link has expired | `exponetdb dev owner --lab demo --email you@example.test --reissue --open` |
| anything else | `exponetdb doctor`, then `exponetdb dev status --lab demo` |

## What next

- **Change the database safely:** the first migration, planned, applied and
  verified: [quickstart, sections 7 and 8](./15-cli/quickstart.md#7-a-migration-locally).
  For the production half, connect the lab's second server the same way, as
  tier `prod`, and sign in with `exponetdb login --preset developer:prod`.
- **Your own PostgreSQL server** instead of the lab's. A server with real data,
  or an ExponetDB that keeps running, is production use and needs a permission
  first ([license](../LICENSE), sections 1.11 and 5):
  [Onboard an existing self-managed cluster](./12-operations/onboard-external-cluster.md).
  The steps are the ones above. The server needs PostgreSQL 16, 17 or 18, TLS
  with a certificate for its name, and a network path from ExponetDB. A
  database on a hosted provider can be connected
  [for observation only](./12-operations/onboard-external-cluster.md#a-hosted-provider-observe-only).
- **Let an AI agent work with it:** [MCP clients](./05-mcp/clients/).
- **Backups:** the lab cannot make any. ExponetDB backs up through an agent on
  the database host, which needs a Linux server with systemd
  ([node runbook](./12-operations/node-runbook.md)) and a backup repository on
  it ([adoption](./09-backups-and-restore/adoption.md)). A backup counts as
  proven only after it was restored and counted.

Stop the lab with `exponetdb dev stop --lab demo`. Remove everything:

```sh
exponetdb logout
exponetdb dev destroy --lab demo --yes
rm -r ~/first-database
```

The `ExponetDB` directory, Node.js and the `exponetdb` command in `~/.local`, and
Bun in `~/.bun` stay until you delete them. So do the image `exponetdb-lab`
(`docker image ls`) and the last logs in `~/.config/exponetdb/lab-exports`.
