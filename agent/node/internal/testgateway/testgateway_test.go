package testgateway

import (
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net/http"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/protocol"
	"github.com/davdxpx/ExponetDB/agent/node/internal/testpki"
)

// A completion whose stream is reset while the gateway reads its body must
// not deadlock the gateway (CI of #99, 2026-12-06). The HTTP/2 serve loop
// calls the ConnState hook (StateIdle) in closeStream before it closes the
// stream's body; a handler that read the body while holding g.mu, and a hook
// that took g.mu for every state, waited for each other for good, and
// httptest.Server.Close in the cleanup hung behind them.
func TestAResetCompletionNeverDeadlocksTheGateway(t *testing.T) {
	g := New(t, time.Now())
	pub, key, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	cert := g.PKI.Node(pub, Installation, NodeID, testpki.NodeOptions{})
	roots := x509.NewCertPool()
	roots.AddCert(g.PKI.Root.Cert)
	transport := &http.Transport{ForceAttemptHTTP2: true, TLSClientConfig: &tls.Config{
		MinVersion: tls.VersionTLS13, RootCAs: roots, ServerName: ServerName,
		Certificates: []tls.Certificate{{Certificate: [][]byte{cert.DER, g.PKI.IssuingCA.DER}, PrivateKey: key}},
	}}
	t.Cleanup(transport.CloseIdleConnections)

	body, feed := io.Pipe()
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, g.URL()+"/agent/v1/jobs/job_1/complete", body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Exponetdb-Protocol", protocol.ProtocolID)
	req.Header.Set("X-Exponetdb-Agent-Version", "1.0.0")
	answered := make(chan error, 1)
	go func() {
		resp, err := (&http.Client{Transport: transport}).Do(req)
		if err == nil {
			resp.Body.Close()
		}
		answered <- err
	}()
	// Part of the body, then a stall: the handler is reading the body.
	if _, err := feed.Write([]byte(`{"nodeId":`)); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	// The agent gives up: the stream is reset while the body is being read.
	cancel()
	<-answered

	// The gateway still answers: its state is readable and the completion's
	// handler finished (the partial body is recorded as one delivery).
	readable := make(chan int, 1)
	go func() {
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if n := g.Received("job_1"); n == 1 {
				readable <- n
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
		readable <- g.Received("job_1")
	}()
	select {
	case n := <-readable:
		if n != 1 {
			t.Fatalf("the reset completion was received %d times", n)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("deadlock: the gateway's state is not readable after a completion's stream was reset")
	}
}
