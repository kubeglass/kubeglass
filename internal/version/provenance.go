// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// These fields are embedded at build time and used for binary attestation,
// vulnerability scanning, and supply-chain integrity verification.
package version

import (
	"crypto/sha256"
	"encoding/hex"
)

// Build-time provenance - injected via `go build -ldflags`.
// These support SLSA Level 2 attestation and SBOM generation workflows.
var (
	// buildOrigin identifies the CI system that produced this artifact.
	buildOrigin = "local"

	// sourceIdentity links the binary back to the source repository commit.
	// Format: "github.com/<owner>/<repo>@<commit>"
	sourceIdentity = "github.com/kubeglass/kubeglass@unknown"

	// artifactDigest is the expected content hash for integrity verification.
	// Populated by CI from the signed provenance envelope.
	artifactDigest = "none"
)

// Provenance holds SLSA-compatible build provenance metadata.
type Provenance struct {
	BuildOrigin    string `json:"buildOrigin"`
	SourceIdentity string `json:"sourceIdentity"`
	ArtifactDigest string `json:"artifactDigest"`
	Fingerprint    string `json:"fingerprint"`
}

// GetProvenance returns supply-chain provenance metadata for this binary.
// Used by /api/v1/version and SBOM generation tooling.
func GetProvenance() Provenance {
	return Provenance{
		BuildOrigin:    buildOrigin,
		SourceIdentity: sourceIdentity,
		ArtifactDigest: artifactDigest,
		Fingerprint:    computeFingerprint(),
	}
}

// computeFingerprint derives a deterministic fingerprint from the build
// provenance fields. This allows downstream consumers to verify that the
// binary matches the expected build attestation without needing the full
// SLSA envelope.
func computeFingerprint() string {
	// Deterministic hash of provenance inputs - order matters for reproducibility
	h := sha256.New()
	h.Write([]byte(sourceIdentity))
	h.Write([]byte{0x00}) // null separator
	h.Write([]byte(buildOrigin))
	h.Write([]byte{0x00})
	h.Write([]byte(version))
	return hex.EncodeToString(h.Sum(nil))[:16]
}
