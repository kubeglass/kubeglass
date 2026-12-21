// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package updates

import (
	"bytes"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

// How this copy of KubeGlass was installed.
const (
	MethodHomebrew = "homebrew"
	// MethodHelm is the Helm chart, which names its release and namespace
	// (KUBEGLASS_HELM_RELEASE, KUBEGLASS_HELM_NAMESPACE).
	MethodHelm = "helm"
	// MethodDocker is the container image run with Docker or another
	// container runtime, outside Kubernetes.
	MethodDocker = "docker"
	// MethodKubernetes is the container image in a cluster without the chart.
	MethodKubernetes = "kubernetes"
	MethodDeb        = "deb"
	MethodRPM        = "rpm"
	MethodAPK        = "apk"
	// MethodBinary is an archive from the release page, or a build from source.
	MethodBinary = "binary"
)

const (
	// EnvHelmRelease is the Helm release's name, which the chart sets.
	EnvHelmRelease = "KUBEGLASS_HELM_RELEASE"
	// EnvHelmNamespace is the Helm release's namespace, which the chart sets.
	EnvHelmNamespace = "KUBEGLASS_HELM_NAMESPACE"
	// envInContainer is set by the container image (config.EnvInContainer).
	envInContainer = "KUBEGLASS_IN_CONTAINER"

	image    = "ghcr.io/kubeglass/kubeglass"
	chart    = "oci://ghcr.io/kubeglass/charts/kubeglass"
	homebrew = "kubeglass/tap/kubeglass" // the cask in the project's tap
	// homebrewFormula is the formula, built from source, in homebrew/core.
	homebrewFormula = "kubeglass"
	packageAt       = "/usr/bin/kubeglass" // where the deb, rpm and apk put the binary
	// DocsURL explains every way to upgrade.
	DocsURL = "https://kubeglass.com/docs/getting-started/installation/#upgrading"
)

// dnsName is a Helm release's or a namespace's name, safe to put in a
// command: lowercase letters, digits, "-" and ".".
var dnsName = regexp.MustCompile(`^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$`)

// Detected is how this copy was installed, found once at startup.
type Detected struct {
	Method        string
	HelmRelease   string
	HelmNamespace string
	// HomebrewFormula is set when Homebrew installed the formula, not the
	// tap's cask.
	HomebrewFormula bool
	GOOS, GOARCH    string
}

// Install says how to install a version the way this copy was installed.
type Install struct {
	Method string `json:"method"`
	// Commands install the version, one shell command each, in order.
	Commands []string `json:"commands,omitempty"`
	// Image is the version's container image (MethodDocker, MethodKubernetes).
	Image string `json:"image,omitempty"`
	// File and DownloadURL are the version's file for this system
	// (packages and MethodBinary), when the release has one.
	File        string `json:"file,omitempty"`
	DownloadURL string `json:"downloadUrl,omitempty"`
	// ReleaseURL is the version's release page.
	ReleaseURL string `json:"releaseUrl,omitempty"`
	DocsURL    string `json:"docsUrl"`
}

// System is what Detect reads, so tests can give their own.
type System struct {
	Getenv     func(string) string
	Executable string
	Exists     func(string) bool
	ReadFile   func(string) ([]byte, error)
	GOOS       string
	GOARCH     string
}

// Here is the System KubeGlass runs on.
func Here() System {
	exe, err := os.Executable()
	if err == nil {
		if resolved, err := filepath.EvalSymlinks(exe); err == nil {
			exe = resolved
		}
	}
	return System{
		Getenv:     os.Getenv,
		Executable: exe,
		Exists:     func(path string) bool { _, err := os.Stat(path); return err == nil },
		ReadFile:   os.ReadFile,
		GOOS:       runtime.GOOS,
		GOARCH:     runtime.GOARCH,
	}
}

// Detect works out how KubeGlass was installed on sys.
func Detect(sys System) Detected {
	d := Detected{Method: MethodBinary, GOOS: sys.GOOS, GOARCH: sys.GOARCH}
	release, namespace := sys.Getenv(EnvHelmRelease), sys.Getenv(EnvHelmNamespace)
	switch {
	case dnsName.MatchString(release) && dnsName.MatchString(namespace):
		d.Method, d.HelmRelease, d.HelmNamespace = MethodHelm, release, namespace
	case sys.Getenv(envInContainer) != "" && sys.Getenv("KUBERNETES_SERVICE_HOST") != "":
		d.Method = MethodKubernetes
	case sys.Getenv(envInContainer) != "":
		d.Method = MethodDocker
	case strings.Contains(filepath.ToSlash(sys.Executable), "/Caskroom/kubeglass/"):
		d.Method = MethodHomebrew
	case strings.Contains(filepath.ToSlash(sys.Executable), "/Cellar/kubeglass/"):
		d.Method, d.HomebrewFormula = MethodHomebrew, true
	case sys.Executable == packageAt:
		switch {
		case sys.Exists("/var/lib/dpkg/info/kubeglass.list"):
			d.Method = MethodDeb
		case apkInstalled(sys):
			d.Method = MethodAPK
		case sys.Exists("/usr/bin/rpm") || sys.Exists("/bin/rpm"):
			d.Method = MethodRPM
		}
	}
	return d
}

// apkInstalled reports whether Alpine's package database lists kubeglass.
func apkInstalled(sys System) bool {
	db, err := sys.ReadFile("/lib/apk/db/installed")
	if err != nil {
		return false
	}
	return bytes.HasPrefix(db, []byte("P:kubeglass\n")) || bytes.Contains(db, []byte("\nP:kubeglass\n"))
}

// For says how to install version the way d was installed. With no
// version (no check has worked yet) it names only the method.
func (d Detected) For(version string) Install {
	in := Install{Method: d.Method, DocsURL: DocsURL}
	if version == "" {
		return in
	}
	in.ReleaseURL = NotesURL(version)
	switch d.Method {
	case MethodHomebrew:
		if d.HomebrewFormula {
			in.Commands = []string{"brew upgrade " + homebrewFormula}
			break
		}
		// A fully qualified name also trusts the cask if Homebrew doesn't yet.
		in.Commands = []string{"brew upgrade " + homebrew}
	case MethodHelm:
		in.Commands = []string{"helm upgrade " + d.HelmRelease + " " + chart +
			" --namespace " + d.HelmNamespace + " --version " + version + " --reset-then-reuse-values"}
	case MethodDocker:
		in.Image = image + ":" + version
		in.Commands = []string{"docker pull " + image + ":latest"}
	case MethodKubernetes:
		in.Image = image + ":" + version
	case MethodDeb, MethodRPM, MethodAPK, MethodBinary:
		in.File = d.file(version)
		if in.File == "" {
			return in
		}
		in.DownloadURL = releasesURL + "/download/v" + version + "/" + in.File
		switch d.Method {
		case MethodDeb:
			in.Commands = []string{"curl -fLO " + in.DownloadURL, "sudo apt install ./" + in.File}
		case MethodRPM:
			in.Commands = []string{"curl -fLO " + in.DownloadURL, "sudo rpm -U " + in.File}
		case MethodAPK:
			// The release's apk packages aren't signed with an Alpine key.
			in.Commands = []string{"curl -fLO " + in.DownloadURL, "sudo apk add --allow-untrusted ./" + in.File}
		}
	}
	return in
}

// file is the release's file of version for d's method and system, as
// .goreleaser.yml names them, or "" when the release has none for it.
func (d Detected) file(version string) string {
	if d.GOARCH != "amd64" && d.GOARCH != "arm64" {
		return ""
	}
	// rpm and apk name the architectures as the kernel does.
	machine := map[string]string{"amd64": "x86_64", "arm64": "aarch64"}[d.GOARCH]
	switch d.Method {
	case MethodDeb:
		return "kubeglass_" + version + "_" + d.GOARCH + ".deb"
	case MethodRPM:
		return "kubeglass-" + version + "-1." + machine + ".rpm"
	case MethodAPK:
		return "kubeglass_" + version + "_" + machine + ".apk"
	}
	switch d.GOOS {
	case "linux", "darwin":
		return "kubeglass_" + version + "_" + d.GOOS + "_" + d.GOARCH + ".tar.gz"
	case "windows":
		return "kubeglass_" + version + "_windows_" + d.GOARCH + ".zip"
	}
	return ""
}
