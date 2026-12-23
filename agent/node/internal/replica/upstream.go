package replica

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

// Upstream is the primary a standby reads from. Every part is a typed value;
// the password is never one of them, only the file that holds it.
type Upstream struct {
	Host string
	Port int
	User string
	// ApplicationName names the standby in the primary's pg_stat_replication.
	ApplicationName string
	Slot            string
	// SSLMode is verify-full outside a disposable lab.
	SSLMode     string
	SSLRootCert string
	PassFile    string
}

// The values are written into a configuration file and a connection string:
// none of these patterns admits a quote, a backslash or a space.
var (
	hostRE    = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9.:-]{0,251}[A-Za-z0-9])?$`)
	roleRE    = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,62}$`)
	pathRE    = regexp.MustCompile(`^/[A-Za-z0-9/._-]{1,999}$`)
	slotRE    = regexp.MustCompile(`^` + SlotPrefix + `[a-z0-9_]{1,53}$`)
	sslModeRE = regexp.MustCompile(`^(verify-full|disable)$`)
)

// connection is the libpq connection string.
func (u Upstream) connection() (string, error) {
	if !hostRE.MatchString(u.Host) || u.Port < 1 || u.Port > 65535 || !roleRE.MatchString(u.User) ||
		!roleRE.MatchString(u.ApplicationName) || !slotRE.MatchString(u.Slot) || !sslModeRE.MatchString(u.SSLMode) ||
		(u.SSLRootCert != "" && !pathRE.MatchString(u.SSLRootCert)) || (u.PassFile != "" && !pathRE.MatchString(u.PassFile)) {
		return "", fmt.Errorf("replica: the upstream connection is not valid")
	}
	if u.SSLMode == "verify-full" && u.SSLRootCert == "" {
		return "", fmt.Errorf("replica: verify-full needs the certificate authority's file")
	}
	info := []string{"host=" + u.Host, "port=" + strconv.Itoa(u.Port), "user=" + u.User,
		"application_name=" + u.ApplicationName, "sslmode=" + u.SSLMode, "connect_timeout=10"}
	if u.SSLRootCert != "" {
		info = append(info, "sslrootcert="+u.SSLRootCert)
	}
	if u.PassFile != "" {
		info = append(info, "passfile="+u.PassFile)
	}
	return strings.Join(info, " "), nil
}

func (u Upstream) render() ([]byte, error) {
	info, err := u.connection()
	if err != nil {
		return nil, err
	}
	return []byte("# Written by the ExponetDB node: the primary this server follows as a standby.\n" +
		"primary_conninfo = '" + info + "'\n" +
		"primary_slot_name = '" + u.Slot + "'\n" +
		"recovery_target_timeline = 'latest'\n"), nil
}

// noUpstream is the connection file of a server that follows nobody. The
// timeline setting only changes at a start: a fenced server starts with
// "latest", so that it can follow the new primary without another restart.
// "current" keeps a server on its own timeline beside the files of one that
// never began.
func noUpstream(timeline string) []byte {
	return []byte("# Written by the ExponetDB node: this server follows no primary.\n" +
		"primary_conninfo = ''\n" +
		"primary_slot_name = ''\n" +
		"recovery_target_timeline = '" + timeline + "'\n")
}

// ErrConfiguration: the server's own configuration would break the step. The
// step did not happen. A server that was stopped for it stays off until the step
// is repeated.
var ErrConfiguration = errors.New("replica: the server's configuration does not allow this step")

// recoveryTargets are the settings that make a standby end its recovery by
// itself.
var recoveryTargets = []string{"recovery_target", "recovery_target_lsn", "recovery_target_name", "recovery_target_time", "recovery_target_xid"}

const (
	targetSet = "a recovery target is set"
	// targetsSQL finds them in what is loaded and in the files the next start
	// reads.
	targetsSQL = `SELECT '` + targetSet + `' AS why, name FROM pg_catalog.pg_settings
			WHERE name IN ('recovery_target', 'recovery_target_lsn', 'recovery_target_name', 'recovery_target_time', 'recovery_target_xid')
			AND setting <> ''
		UNION SELECT '` + targetSet + `', name FROM pg_catalog.pg_file_settings
			WHERE name IN ('recovery_target', 'recovery_target_lsn', 'recovery_target_name', 'recovery_target_time', 'recovery_target_xid')
			AND setting <> ''`
)

// checkTargets refuses a server that could end its recovery by itself. Hold
// asks for no more than that: what else is wrong with the standby must not keep
// the fenced primary from being released.
func checkTargets(ctx context.Context, c *pgwire.Conn) error {
	rows, err := c.Query(ctx, targetsSQL+` ORDER BY 1, 2 LIMIT 1`)
	return refused(rows, err)
}

// refused is the answer to a query for reasons.
func refused(rows *pgwire.Rows, err error) error {
	if err != nil || len(rows.Each()) == 0 {
		return err
	}
	return fmt.Errorf("%w: %s: %s", ErrConfiguration, rows.Each()[0].Text("name"), rows.Each()[0].Text("why"))
}

// checkConfiguration refuses what would undo the fence or keep the server from
// coming back, in what is loaded and in the files the next start reads:
//
//   - a recovery target (a restore to a point in time leaves one): with it a
//     standby ends its recovery by itself, and may promote itself;
//   - the upstream connection set anywhere but in ConnectionFile:
//     postgresql.auto.conf would win over it;
//   - hot_standby off: the server could not be asked any more;
//   - a line PostgreSQL refuses, or one that waits for a restart: the restart
//     would fail or change more than the plan said. ExponetDB's own timeline
//     setting may wait: a step that was cut short leaves it so.
//
// Only the names of settings are reported, never a value.
func (m *Member) checkConfiguration(ctx context.Context, c *pgwire.Conn) error {
	rows, err := c.Query(ctx, targetsSQL+`
		UNION SELECT 'another file than ExponetDB''s sets it', name FROM pg_catalog.pg_file_settings
			WHERE name IN ('primary_conninfo', 'primary_slot_name', 'recovery_target_timeline') AND sourcefile <> $1
		UNION SELECT 'the server was started with it', name FROM pg_catalog.pg_settings
			WHERE name IN ('primary_conninfo', 'primary_slot_name', 'recovery_target_timeline') AND source NOT IN ('default', 'configuration file')
		UNION SELECT 'it must be on', name FROM pg_catalog.pg_settings WHERE name = 'hot_standby' AND setting <> 'on'
		UNION SELECT 'a line is refused or waits for a restart', COALESCE(name, 'the configuration files')
			FROM pg_catalog.pg_file_settings WHERE error IS NOT NULL
			AND (name IS DISTINCT FROM 'recovery_target_timeline' OR sourcefile IS DISTINCT FROM $1)
		UNION SELECT 'a line is refused or waits for a restart', name FROM pg_catalog.pg_settings
			WHERE pending_restart AND name <> 'recovery_target_timeline'
		ORDER BY 1, 2 LIMIT 1`, m.ConnectionFile)
	return refused(rows, err)
}

// checkIncluded refuses a server that does not read ConnectionFile, which was
// written just now: it would never follow anyone.
func (m *Member) checkIncluded(ctx context.Context, c *pgwire.Conn) error {
	rows, err := c.Query(ctx, `SELECT count(DISTINCT name) AS n FROM pg_catalog.pg_file_settings
		WHERE name IN ('primary_conninfo', 'primary_slot_name', 'recovery_target_timeline') AND sourcefile = $1`, m.ConnectionFile)
	if err != nil {
		return err
	}
	if rows.Each()[0].Int("n") != 3 {
		return fmt.Errorf("%w: the server does not read ExponetDB's connection file", ErrConfiguration)
	}
	return nil
}
