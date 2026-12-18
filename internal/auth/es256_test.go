// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package auth

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"math/big"
	"testing"
)

// Signature verification - ES256 round-trip (missing from oidc_test.go)

func TestVerifyES256_RoundTrip(t *testing.T) {
	t.Parallel()

	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate P-256 key: %v", err)
	}

	input := []byte("header.payload")
	h := sha256.Sum256(input)
	r, s, err := ecdsa.Sign(rand.Reader, priv, h[:])
	if err != nil {
		t.Fatalf("sign: %v", err)
	}

	sig := padBigInt(r, 32)
	sig = append(sig, padBigInt(s, 32)...)

	if err := verifyES256(&priv.PublicKey, input, sig); err != nil {
		t.Fatalf("verifyES256 round-trip failed: %v", err)
	}
}

func TestVerifyES256_WrongKey(t *testing.T) {
	t.Parallel()

	priv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	other, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)

	input := []byte("data")
	h := sha256.Sum256(input)
	r, s, _ := ecdsa.Sign(rand.Reader, priv, h[:])

	sig := padBigInt(r, 32)
	sig = append(sig, padBigInt(s, 32)...)

	if err := verifyES256(&other.PublicKey, input, sig); err == nil {
		t.Fatal("expected verification to fail with wrong key")
	}
}

func TestVerifyES256_WrongLength(t *testing.T) {
	t.Parallel()

	priv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err := verifyES256(&priv.PublicKey, []byte("data"), []byte("short")); err == nil {
		t.Fatal("expected error for wrong signature length")
	}
}

func TestVerifyES256_WrongKeyType(t *testing.T) {
	t.Parallel()

	rsaKey, _ := testRSAKeyPair(t)
	if err := verifyES256(&rsaKey.PublicKey, []byte("data"), make([]byte, 64)); err == nil {
		t.Fatal("expected error for RSA key passed to ES256")
	}
}

// verifyRS256 edge cases

func TestVerifyRS256_WrongKeyType(t *testing.T) {
	t.Parallel()

	ecKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err := verifyRS256(&ecKey.PublicKey, []byte("data"), []byte("sig")); err == nil {
		t.Fatal("expected error for EC key passed to RS256")
	}
}

// verifySignature dispatcher - cover all algorithm branches

func TestVerifySignature_RS256_Branch(t *testing.T) {
	t.Parallel()

	rsaPriv, rsaPub := testRSAKeyPair(t)

	input := []byte("header.payload")
	h := sha256.Sum256(input)

	sig, err := rsa.SignPKCS1v15(rand.Reader, rsaPriv, crypto.SHA256, h[:])
	if err != nil {
		t.Fatalf("sign: %v", err)
	}

	if err := verifySignature("RS256", rsaPub, input, sig); err != nil {
		t.Fatalf("verifySignature(RS256) failed: %v", err)
	}
}

func TestVerifySignature_ES256_Branch(t *testing.T) {
	t.Parallel()

	priv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)

	input := []byte("header.payload")
	h := sha256.Sum256(input)
	r, s, err := ecdsa.Sign(rand.Reader, priv, h[:])
	if err != nil {
		t.Fatalf("sign: %v", err)
	}

	sig := padBigInt(r, 32)
	sig = append(sig, padBigInt(s, 32)...)

	if err := verifySignature("ES256", &priv.PublicKey, input, sig); err != nil {
		t.Fatalf("verifySignature(ES256) failed: %v", err)
	}
}

func TestVerifySignature_ES384_Branch(t *testing.T) {
	t.Parallel()

	priv, _ := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)

	input := []byte("header.payload")
	h := sha384(input)
	r, s, _ := ecdsa.Sign(rand.Reader, priv, h[:])

	sig := padBigInt(r, 48)
	sig = append(sig, padBigInt(s, 48)...)

	if err := verifySignature("ES384", &priv.PublicKey, input, sig); err != nil {
		t.Fatalf("verifySignature(ES384) failed: %v", err)
	}
}

func TestVerifySignature_ES512_Branch(t *testing.T) {
	t.Parallel()

	priv, _ := ecdsa.GenerateKey(elliptic.P521(), rand.Reader)

	input := []byte("header.payload")
	h := sha512sum(input)
	r, s, _ := ecdsa.Sign(rand.Reader, priv, h[:])

	sig := padBigInt(r, 66)
	sig = append(sig, padBigInt(s, 66)...)

	if err := verifySignature("ES512", &priv.PublicKey, input, sig); err != nil {
		t.Fatalf("verifySignature(ES512) failed: %v", err)
	}
}

// parseRSAJWK edge cases

func TestParseRSAJWK_MissingN(t *testing.T) {
	t.Parallel()

	key := jwkKey{KeyType: "RSA", N: "", E: "AQAB"}
	if _, _, err := parseRSAJWK(key); err == nil {
		t.Error("expected error for missing N")
	}
}

func TestParseRSAJWK_MissingE(t *testing.T) {
	t.Parallel()

	key := jwkKey{KeyType: "RSA", N: b64url(big.NewInt(12345).Bytes()), E: ""}
	if _, _, err := parseRSAJWK(key); err == nil {
		t.Error("expected error for missing E")
	}
}

func TestParseRSAJWK_InvalidBase64(t *testing.T) {
	t.Parallel()

	key := jwkKey{KeyType: "RSA", N: "!!!invalid!!!", E: "AQAB"}
	if _, _, err := parseRSAJWK(key); err == nil {
		t.Error("expected error for invalid base64 in N")
	}

	key2 := jwkKey{KeyType: "RSA", N: b64url(big.NewInt(12345).Bytes()), E: "!!!invalid!!!"}
	if _, _, err := parseRSAJWK(key2); err == nil {
		t.Error("expected error for invalid base64 in E")
	}
}

func TestParseRSAJWK_DefaultAlgorithm(t *testing.T) {
	t.Parallel()

	// Build valid N and E from a real RSA key.
	_, pub := testRSAKeyPair(t)
	nBytes := pub.N.Bytes()
	eBytes := big.NewInt(int64(pub.E)).Bytes()

	key := jwkKey{
		KeyType: "RSA",
		N:       b64url(nBytes),
		E:       b64url(eBytes),
	}

	_, alg, err := parseRSAJWK(key)
	if err != nil {
		t.Fatalf("parseRSAJWK: %v", err)
	}
	if alg != "RS256" {
		t.Errorf("default algorithm = %q, want %q", alg, "RS256")
	}
}

// parseECJWK edge cases

func TestParseECJWK_MissingIndividualParams(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		key  jwkKey
	}{
		{"missing X", jwkKey{KeyType: "EC", X: "", Y: "abc", Curve: "P-256"}},
		{"missing Y", jwkKey{KeyType: "EC", X: "abc", Y: "", Curve: "P-256"}},
		{"missing curve", jwkKey{KeyType: "EC", X: "abc", Y: "abc", Curve: ""}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, _, err := parseECJWK(tc.key); err == nil {
				t.Errorf("expected error for %s", tc.name)
			}
		})
	}
}

func TestParseECJWK_UnsupportedCurveP192(t *testing.T) {
	t.Parallel()

	key := jwkKey{KeyType: "EC", X: "abc", Y: "abc", Curve: "P-192"}
	if _, _, err := parseECJWK(key); err == nil {
		t.Error("expected error for unsupported curve")
	}
}

func TestParseECJWK_InvalidBase64(t *testing.T) {
	t.Parallel()

	key := jwkKey{KeyType: "EC", X: "!!!invalid!!!", Y: "abc", Curve: "P-256"}
	if _, _, err := parseECJWK(key); err == nil {
		t.Error("expected error for invalid base64 in X")
	}
}

func TestParseECJWK_AllCurves(t *testing.T) {
	t.Parallel()

	curves := []struct {
		name    string
		curve   elliptic.Curve
		jwtCurv string
		wantAlg string
	}{
		{"P-256", elliptic.P256(), "P-256", "ES256"},
		{"P-384", elliptic.P384(), "P-384", "ES384"},
		{"P-521", elliptic.P521(), "P-521", "ES512"},
	}

	for _, tc := range curves {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			priv, err := ecdsa.GenerateKey(tc.curve, rand.Reader)
			if err != nil {
				t.Fatalf("generate key: %v", err)
			}

			key := jwkKey{
				KeyType: "EC",
				X:       b64url(priv.X.Bytes()),
				Y:       b64url(priv.Y.Bytes()),
				Curve:   tc.jwtCurv,
			}

			_, alg, err := parseECJWK(key)
			if err != nil {
				t.Fatalf("parseECJWK: %v", err)
			}
			if alg != tc.wantAlg {
				t.Errorf("algorithm = %q, want %q", alg, tc.wantAlg)
			}
		})
	}
}

// parseJWK dispatcher

func TestParseJWK_UnsupportedKeyType(t *testing.T) {
	t.Parallel()

	key := jwkKey{KeyType: "OKP"}
	if _, _, err := parseJWK(key); err == nil {
		t.Error("expected error for unsupported key type")
	}
}

// base64URLDecode edge cases

func TestBase64URLDecode_ValidAndInvalid(t *testing.T) {
	t.Parallel()

	// Valid round-trip.
	original := []byte("hello-world")
	encoded := b64url(original)
	decoded, err := base64URLDecode(encoded)
	if err != nil {
		t.Fatalf("base64URLDecode: %v", err)
	}
	if !bytes.Equal(decoded, original) {
		t.Errorf("round-trip mismatch: got %q, want %q", decoded, original)
	}

	// Invalid input.
	if _, err := base64URLDecode("!!!"); err == nil {
		t.Error("expected error for invalid base64url")
	}
}
