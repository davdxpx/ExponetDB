You are my (davdxpx, the owner's) local session for ExponetDB. Take over everything around pull requests, merges, releases and the deployment of the maturation work, through gh and the APIs, as me. The engineering work (branches, fixes, reviews, verification) stays with the orchestrating cloud session; it publishes what is ready to merge on the branch `release/maturation-landing`. I am at the keyboard only for the decisions marked ASK.

Ground rules (all parts)
- Work in my local clone of davdxpx/ExponetDB. Read CLAUDE.md first and follow it. Then read exponetdb-docs/12-operations/pull-requests.md, versioning.md (§3, §3a, §5, §8), upgrades.md §1 and §1.1, deployment.md §2 and §6, and the deployment records 2026-11-05-reos-01-cce2ee05-and-node-0.7.1.md and, on branch docs/deploy-bfa6e51b (open PR #76), 2026-11-09-reos-01-bfa6e51b.md.
- The landing queue is `git fetch origin release/maturation-landing && git show origin/release/maturation-landing:exponetdb-docs/14-roadmap/maturation/landing/READY.md`; the PR bodies are the files next to it. Re-read it before every PR you open or merge. Never merge that branch.
- Merge a PR only when (1) its head SHA equals the verified head in READY.md, (2) every check is green, including `ci-ok` and `PR checks`, and (3) GitHub reports it mergeable. If a branch moved, wait for READY.md to show the new head.
- Never edit code, tests or branches of the queue yourself. If a check fails, read its log. Each failed job may be re-run once (`gh run rerun <run-id> --failed`), and only when the failure is unrelated to the PR's diff (it names a service or test the diff does not touch). Never skip, disable or loosen a test. If it stays red, or the failure is the PR's own, stop that PR and tell me what failed. The orchestrating session fixes it and updates READY.md.
- No attribution anywhere: no "Generated with Claude Code", no Co-Authored-By, no session links, in commits, PR bodies, comments and releases. Check each PR body after creating it (`gh pr view <n> --json body`) and edit out any footer. Post no comments on GitHub.
- Merge with a merge commit only: `gh api -X PUT repos/davdxpx/ExponetDB/pulls/<n>/merge -f merge_method=merge -f sha=<verified head> -f commit_title="<PR title> (#<n>)" -f commit_message="Developed by @davdxpx"`.
- Your own commits (only the deployment record): author `𝕏0L0™ <davdxpx@gmail.com>`, message ending "Developed by @davdxpx".
- Never print a token, password, key or person's address. Never contact or change a managed target beyond what part B says; no break-glass.

Part A: release 1 (now)
1. `gh variable list --repo davdxpx/ExponetDB`: if RELEASE_HOLD is true, set it to false (`gh variable set RELEASE_HOLD --body false --repo davdxpx/ExponetDB`). Check that no open issue carries the label `release: hold`; if one does, ASK me.
2. For rows 1 to 4 of READY.md, open the PRs now, all at once, so their CI runs in parallel: `gh pr create --repo davdxpx/ExponetDB --base main --head <branch> --title "<title>" --body-file <body file from the landing branch>`. Check each body for a footer.
3. Watch them (`gh pr checks <n> --watch`). Merge in the queue order (1, 2, 3, 4) as each is green and still mergeable. Before merging row 4, add its label: `gh pr edit <n> --add-label "release: now"`.
4. Watch the CI run on main for the merge commit of row 4. When it is green, the release workflow cuts at once. Verify:
   - a release commit by exponet-bot on main;
   - the tags exponetdb@0.10.7.0, cli@0.7.0 and node-agent@0.8.0 (or what the cut computed; tell me if it differs from these);
   - the GitHub releases published (not draft);
   - sdk still a draft (it is cut only by hand, do not cut it).
   If main CI is red, nothing is released: apply the failure rules above and tell me.

Part B: deploy release 1 on reos-01
Access as in the records: SSH to reos-01 as the operations user, the Coolify API with my rollout key through the SSH tunnel (or the Coolify MCP).

1. Which release
- The version is the newest published (not draft) GitHub release whose tag starts with `exponetdb@` (four parts, e.g. exponetdb@0.10.7.0): `gh api repos/davdxpx/ExponetDB/releases --jq '[.[] | select(.draft==false and (.tag_name|startswith("exponetdb@")))][0]'`. If none is newer than what runs, stop and tell me.
- Check: the tag's commit is on main; the CI run of that commit on main is green (`ci-ok` success); `apps/server/version.json` at the tag equals the version.
- Find what runs now: the image tags of `serve`, `gateway`, `worker` and `exponetdb-migrate` in Coolify and `buildCommit` of the running roles. This is the "previous release" of the record.

2. Image
- As in the 2026-11-09 record: on reos-01 build the image from `git archive <tag commit>`, check that its `org.opencontainers.image.revision` label is the tag's commit and its version label is the release version, and push it to the local registry under the `sha256-<id>` tag. (If reos-01 is already logged in to ghcr.io with a read token, you may instead run the `publish-image` workflow with input `release=exponetdb@<version>` and pull `ghcr.io/davdxpx/exponetdb:<version>`; check the same labels.)
- In Coolify an image line must keep `:` before a `sha256-…` tag (an `@` starts no container); a role description must not contain `;`.

3. Preflight (changes nothing)
- From the new image, with a runtime login, `exponetdb control-store status`: note `pending` (expected: the additive maturation bundles, e.g. break-glass, notification outbox, breakglass-row-holds, approval-rejection-reasons). Show me the list.
- `exponetdb node list`: the node agent on reos-db-01 runs 0.7.1; it stays (the server accepts it; protocol and capabilities are additive).
- Settings: the only new variable since bfa6e51b is `EXPONETDB_CONTROL_STORE_TLS`. Set it to `disable` on `serve`, `gateway`, `worker` and `exponetdb-migrate` (deployment.md §2: the roles reach exponetdb-control over the Coolify network; without it they start but report degraded). Check the worker has `EXPONETDB_SHUTDOWN_TIMEOUT_MS=120000` and a stop grace period of at least 130 s; if not, set them. Names only in your output, never values of secrets.

4. Drain and backup (stop if any step fails)
- No operation `running` or `verifying` (`exponetdb operation list --state running`, then `--state verifying`) and an empty Coolify deployment queue.
- Dump the Control Store (`pg_dumpall` of exponetdb-control) to `/home/reos/exponetdb-backups/control-<UTC timestamp>-pre-<version>.sql.gz`, `gzip -t` it, copy it off the host to my machine, and restore it once into a throwaway PostgreSQL container with `psql -v ON_ERROR_STOP=1`; then remove that container. This dump is the only rollback.

5. Upgrade (expect about 20 s of downtime for the Web App, REST and MCP)
- Set the new tag on `exponetdb-migrate`, `serve`, `gateway` and `worker` through the Coolify API.
- Run the migration resource once. Record exit status and output: exit 0, `state.status: current`, `applied` naming the bundles.
- Deploy `worker`, `serve` and `gateway` from the same image digest. Not one role at a time on different builds (upgrades.md §1: serve and worker run one build). Wait for each to be healthy.

6. After (record every result)
- `/healthz/ready` 200 on each role and `buildCommit` = the tag's commit; `GET /api/v1/installation` shows `version` (three parts) and `releaseVersion` = the release.
- `exponetdb control-store status`: `current`, `pending` empty; `exponetdb keyring status`: nothing missing or mismatched; `exponetdb audit verify`: ok; `GET /api/v1/installation/health`; every node `active`.
- One read on the REOSA staging target (health and schema) and one plan there that you withdraw again without applying. No apply anywhere unless I name a bundle. Never any write, plan or apply on the REOSA production target, no break-glass, no change to any managed target.
- If anything fails after the migration: do NOT start the old image (it refuses a newer store). Stop and ASK me: roll forward or restore the dump (RB-10).

7. Node agent 0.8.0 on reos-db-01 (optional, ASK first)
- Only if I say yes in this session. Build from the tag `node-agent@0.8.0` (agent/node/packaging/build.sh), check SHA256SUMS, keep the 0.7.1 binaries for rollback, replace /usr/bin/exponetdb-node and /usr/sbin/exponetdb-node-helper, restart exponetdb-node-helper.service and exponetdb-node.service, check `exponetdb-node version` and the node `active`. Do not restart PostgreSQL.

8. Record
- Write exponetdb-docs/12-operations/deployments/<date>-reos-01-exponetdb-<version>.md in the style of the 2026-11-09 record: status, measured window, source release (tag, commit, image tag), previous release, steps, migration output, the checks of step 6 with results, what was not verified, rollback anchor (the dump; the old image refuses a migrated store), access used (no credentials).
- Commit on a new branch `docs/deploy-<version>` as `𝕏0L0™ <davdxpx@gmail.com>`, message ending "Developed by @davdxpx", no Co-Authored-By, no session link, no "Generated with" line (also not in the PR). Push, open the PR with gh as me, title `docs: rollout of exponetdb <version> on reos-01`, and give me the link. Merge that PR yourself once its checks are green (merge commit, title and message as above; it is not in the queue, so no verified head is needed). Leave PR #76 as it is.


Part C: release 2 (later today)
- Check READY.md every 15 minutes (`git fetch origin release/maturation-landing`) until rows 5 to 7 (migration authoring, web lifecycle, final report) have verified heads. Then open and merge them exactly as in part A, in order. Add `release: now` to row 7 (the final report) before merging it. Verify the cut as in A.4.
- Deploy that release with part B again (a new record, previous release = release 1).
- If the rows are not ready by 03:30 UTC, set RELEASE_HOLD back to true and tell me, so the 04:17 UTC daily cut does not release a half-landed state.

When done with each part, tell me in a few lines: PRs and merge commits, release versions, deploy result (downtime, migration, checks), anything not verified, and whether the node agent was changed.
