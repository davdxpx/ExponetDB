// Package agentlog names the agent's log lines that another program reads: the
// setup of a host waits for them (internal/hostsetup), and the root helper's
// program must not contain the agent for that.
package agentlog

const (
	// Connected: ExponetDB accepted the agent's hello.
	Connected = "connected to ExponetDB"
	// SessionEnded carries the reason in "error".
	SessionEnded = "session ended"
)
