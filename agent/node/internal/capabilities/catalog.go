package capabilities

import (
	"github.com/davdxpx/ExponetDB/agent/node/internal/agent"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helperproto"
)

// All returns the Wave 5 catalog this package implements (the agent adds
// agent.diagnostics@2 and config.update@1 itself). The majors retired by the
// Wave 5 correction (F1: results that carried host values unclassified) are
// not implemented: a job of one is refused as capability_unsupported.
func All(e *Env) []agent.Capability {
	f := func(key, effect string) fixed { return fixed{key: key, effect: effect, env: e} }
	c := func(key, effect string) clusterBound { return clusterBound{f(key, effect)} }
	u := func(key string) unbound { return unbound{f(key, "")} }
	m := func(key, effect string) mapped { return mapped{f(key, effect)} }
	// effect: an apply the helper performs, with its precondition.
	effect := func(key, step string, cluster bool, op string) helperEffect {
		pre := unbound{}.Precondition
		if cluster {
			pre = m(key, step).Precondition
		}
		return helperEffect{precondition: pre, f: f(key, step), op: op}
	}
	restore := func(key string) helperEffect {
		m := m(key, "start_run")
		return helperEffect{precondition: restorable{m}.Precondition, f: m.fixed, op: helperproto.OpRestoreExecute}
	}
	return []agent.Capability{
		postgresStatus{f("postgres.status@1", "")},
		postgresReload{c("postgres.reload@2", "reload")},
		restartPlan{c("postgres.restart.plan@2", "")},
		postgresRestart{c("postgres.restart@1", "restart")},
		configInspect{c("postgres.config.inspect@2", "")},
		configPlan{c("postgres.config.plan@2", "")},
		configApply{c("postgres.config.apply@2", "write_fragment")},
		hbaInspect{c("postgres.hba.inspect@2", "")},
		hbaApply{c("postgres.hba.apply@2", "write_file")},
		tlsInspect{c("postgres.tls.inspect@1", "")},
		tlsPlan{c("postgres.tls.plan@1", "")},
		tlsRotate{c("postgres.tls.rotate@1", "install")},
		rolesInspect{c("postgres.roles.inspect@2", "")},
		rolesPlan{c("postgres.roles.plan@2", "")},
		rolesApply{c("postgres.roles.apply@2", "execute")},
		extensionsInspect{c("postgres.extensions.inspect@1", ""), false},
		extensionsApply{c("postgres.extensions.apply@1", "execute"), false},
		extensionsInspect{c("postgres.extensions.inspect@2", ""), true},
		extensionsApply{c("postgres.extensions.apply@2", "execute"), true},
		postgresCensus{c("postgres.census@1", "")},
		systemHealth{u("system.health@1")},
		rebootRequired{u("system.reboot_required@1")},
		diskStats{f("disk.stats@1", "")},
		memoryStats{u("memory.stats@1")},
		cpuStats{u("cpu.stats@1")},
		forwarded{u("service.status@1"), helperproto.OpServiceStatus},
		logInspect{f("log.inspect@2", "")},
		walStatus{c("wal.status@1", "")},
		walArchiveStatus{c("wal.archive_status@1", "")},
		replicationInspect{c("replication.inspect@1", "")},
		forwarded{u("packages.audit@1"), helperproto.OpPackagesAudit},
		forwarded{u("packages.plan_update@1"), helperproto.OpPackagesPlanUpdate},
		// Wave 9 Part B (ADR-0037): the helper answers every backup and
		// restore capability; starts, cancels and discards are effects.
		mappedForward{m("backup.list@1", ""), helperproto.OpBackupList},
		mappedForward{m("backup.list@2", ""), helperproto.OpBackupList},
		forwarded{u("backup.timers@1"), helperproto.OpBackupTimers},
		effect("backup.run@1", "start_run", true, helperproto.OpBackupRun),
		effect("backup.verify@1", "start_run", true, helperproto.OpBackupVerify),
		effect("backup.verify@2", "start_run", true, helperproto.OpBackupVerify),
		effect("backup.expire@1", "start_run", true, helperproto.OpBackupExpire),
		forwarded{u("run.status@1"), helperproto.OpRunStatus},
		forwarded{u("run.status@2"), helperproto.OpRunStatus},
		effect("run.cancel@1", "stop_run", false, helperproto.OpRunCancel),
		restoreForward{mappedForward{m("restore.prepare@1", ""), helperproto.OpRestorePrepare}},
		restore("restore.execute@1"),
		restore("restore.execute@2"),
		effect("restore.verify@1", "start_run", false, helperproto.OpRestoreVerify),
		effect("restore.discard@1", "remove_scratch", false, helperproto.OpRestoreDiscard),
	}
}
