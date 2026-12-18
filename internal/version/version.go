// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package version

import (
	"fmt"
	"io"
	"runtime"
)

// Build-time variables - injected via `go build -ldflags`.
// These must be var (not const) because the linker overwrites them at build time.
// They are unexported to prevent external mutation; use [GetVersionInfo] to access.
var (
	// version is the semantic version tag (e.g. "v1.2.3").
	version = "dev"

	// commit is the short git commit hash of the build.
	commit = "unknown"

	// buildDate is the ISO 8601 timestamp of the build.
	buildDate = "unknown"
)

// HTTPHeader is set on /healthz responses with the running version, so a
// second `kubeglass` can tell that the port is already KubeGlass.
const HTTPHeader = "X-KubeGlass-Version"

// Info holds structured version information.
type Info struct {
	Version   string `json:"version"`
	Commit    string `json:"commit"`
	BuildDate string `json:"buildDate"`
	GoVersion string `json:"goVersion"`
	Platform  string `json:"platform"`
}

// GetVersionInfo retrieves the full version information as a structured Info value.
func GetVersionInfo() Info {
	return Info{
		Version:   version,
		Commit:    commit,
		BuildDate: buildDate,
		GoVersion: runtime.Version(),
		Platform:  fmt.Sprintf("%s/%s", runtime.GOOS, runtime.GOARCH),
	}
}

// Useful for logging and HTTP User-Agent headers.
func (i Info) String() string {
	return fmt.Sprintf("KubeGlass/%s (commit=%s, built=%s, go=%s, platform=%s)",
		i.Version, i.Commit, i.BuildDate, i.GoVersion, i.Platform)
}

// UserAgent returns a string suitable for HTTP User-Agent headers when making
// outgoing requests (e.g. to the Kubernetes API server or Prometheus).
//
// Format: "kubeglass/v1.0.0 (commit abc123)"
func (i Info) UserAgent() string {
	return fmt.Sprintf("kubeglass/%s (commit %s)", i.Version, i.Commit)
}

// UserAgent is a package-level convenience function that returns a standard
// HTTP User-Agent string derived from the current build information.
//
// This is equivalent to calling GetVersionInfo().UserAgent() but avoids the
// need to import and call both functions at every call site.
//
// Format: "kubeglass/v1.0.0 (commit abc123)"
func UserAgent() string {
	return GetVersionInfo().UserAgent()
}

// PrintVersion writes human-readable version information to the provided writer.
// Pass os.Stdout for CLI output.
func PrintVersion(w io.Writer) {
	info := GetVersionInfo()
	fmt.Fprintf(w, "KubeGlass %s\n", info.Version)
	fmt.Fprintf(w, "  Commit:     %s\n", info.Commit)
	fmt.Fprintf(w, "  Built:      %s\n", info.BuildDate)
	fmt.Fprintf(w, "  Go version: %s\n", info.GoVersion)
	fmt.Fprintf(w, "  Platform:   %s\n", info.Platform)
}
