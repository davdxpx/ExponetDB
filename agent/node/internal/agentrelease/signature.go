package agentrelease

import (
	"crypto/ed25519"
	_ "embed"
	"errors"
	"fmt"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
)

// SignatureSchema and KeysSchema are the schemas of the signature file and of
// the public keys in this program.
const (
	SignatureSchema = "exponetdb.agent-release-signature/v1"
	KeysSchema      = "exponetdb.agent-release-keys/v1"
)

// MaxSignatureBytes bounds a signature file.
const MaxSignatureBytes = 4096

// ErrSignature: the manifest is not signed by a trusted release key.
var ErrSignature = errors.New("agent release: not signed by a trusted release key")

// Key is a release key this program trusts.
type Key struct {
	ID        string // the fingerprint of PublicKey
	PublicKey []byte
}

//go:embed release-keys.json
var releaseKeys []byte

// Keys returns the release keys built into this program. An empty list means
// that no release can be verified and no update is offered.
func Keys() ([]Key, error) { return parseKeys(releaseKeys) }

func parseKeys(data []byte) ([]Key, error) {
	bad := errors.New("agent release: the built-in release keys are damaged")
	value, err := canon.Parse(data)
	if err != nil {
		return nil, bad
	}
	top, err := members(value, "the keys", "keys", "schema")
	if err != nil {
		return nil, bad
	}
	list, isArray := top["keys"].(canon.Array)
	if s, _ := top["schema"].(canon.String); s != KeysSchema || !isArray || len(list) > 2 {
		return nil, bad
	}
	keys := make([]Key, 0, len(list))
	for _, item := range list {
		o, err := members(item, "a key", "keyId", "publicKey", "use")
		if err != nil {
			return nil, bad
		}
		id, _ := o["keyId"].(canon.String)
		text, _ := o["publicKey"].(canon.String)
		raw, ok := nodecrypto.FromB64UOf(string(text), ed25519.PublicKeySize)
		if !ok || nodecrypto.KeyFingerprint(raw) != string(id) || (len(keys) == 1 && keys[0].ID == string(id)) {
			return nil, bad
		}
		keys = append(keys, Key{ID: string(id), PublicKey: raw})
	}
	return keys, nil
}

// SigningInput is what the signature covers: the schema, a line feed and the
// exact bytes of the manifest. A signature made for anything else never fits.
func SigningInput(manifest []byte) []byte {
	return append([]byte(Schema+"\n"), manifest...)
}

// Verify checks the signature over the manifest's bytes with the key it
// names, and only then reads the manifest.
func Verify(manifest, signature []byte, keys []Key) (*Manifest, error) {
	if len(manifest) > MaxManifestBytes || len(signature) > MaxSignatureBytes {
		return nil, fmt.Errorf("%w: a file is too large", ErrSignature)
	}
	value, err := canon.Parse(signature)
	if err != nil {
		return nil, fmt.Errorf("%w: the signature file is not valid JSON", ErrSignature)
	}
	o, err := members(value, "the signature", "keyId", "schema", "signature")
	if err != nil {
		return nil, fmt.Errorf("%w: the signature file has other members", ErrSignature)
	}
	if s, _ := o["schema"].(canon.String); s != SignatureSchema {
		return nil, fmt.Errorf("%w: the signature file has another schema", ErrSignature)
	}
	id, _ := o["keyId"].(canon.String)
	text, _ := o["signature"].(canon.String)
	sig, ok := nodecrypto.FromB64UOf(string(text), ed25519.SignatureSize)
	if !ok {
		return nil, fmt.Errorf("%w: the signature is malformed", ErrSignature)
	}
	for _, key := range keys {
		if key.ID != string(id) {
			continue
		}
		if len(key.PublicKey) != ed25519.PublicKeySize || !ed25519.Verify(key.PublicKey, SigningInput(manifest), sig) {
			return nil, fmt.Errorf("%w: the signature does not verify", ErrSignature)
		}
		return Parse(manifest)
	}
	return nil, fmt.Errorf("%w: unknown key", ErrSignature)
}
