package replica

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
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

func (u Upstream) render() ([]byte, error) {
	if !hostRE.MatchString(u.Host) || u.Port < 1 || u.Port > 65535 || !roleRE.MatchString(u.User) ||
		!roleRE.MatchString(u.ApplicationName) || !slotRE.MatchString(u.Slot) || !sslModeRE.MatchString(u.SSLMode) ||
		(u.SSLRootCert != "" && !pathRE.MatchString(u.SSLRootCert)) || (u.PassFile != "" && !pathRE.MatchString(u.PassFile)) {
		return nil, fmt.Errorf("replica: the upstream connection is not valid")
	}
	if u.SSLMode == "verify-full" && u.SSLRootCert == "" {
		return nil, fmt.Errorf("replica: verify-full needs the certificate authority's file")
	}
	info := []string{"host=" + u.Host, "port=" + strconv.Itoa(u.Port), "user=" + u.User,
		"application_name=" + u.ApplicationName, "sslmode=" + u.SSLMode, "connect_timeout=10"}
	if u.SSLRootCert != "" {
		info = append(info, "sslrootcert="+u.SSLRootCert)
	}
	if u.PassFile != "" {
		info = append(info, "passfile="+u.PassFile)
	}
	return []byte("# Written by the ExponetDB node: the primary this server follows as a standby.\n" +
		"primary_conninfo = '" + strings.Join(info, " ") + "'\n" +
		"primary_slot_name = '" + u.Slot + "'\n" +
		"recovery_target_timeline = 'latest'\n"), nil
}
