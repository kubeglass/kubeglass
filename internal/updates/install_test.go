// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package updates

import (
	"errors"
	"reflect"
	"testing"
)

func fakeSystem(env map[string]string, exe string, files map[string]string, goos, goarch string) System {
	return System{
		Getenv:     func(k string) string { return env[k] },
		Executable: exe,
		Exists:     func(p string) bool { _, ok := files[p]; return ok },
		ReadFile: func(p string) ([]byte, error) {
			if s, ok := files[p]; ok {
				return []byte(s), nil
			}
			return nil, errors.New("not found")
		},
		GOOS:   goos,
		GOARCH: goarch,
	}
}

func TestDetect(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		sys  System
		want string
	}{
		{"Homebrew on a Mac", fakeSystem(nil, "/opt/homebrew/Caskroom/kubeglass/1.0.1/kubeglass", nil, "darwin", "arm64"), MethodHomebrew},
		{"Homebrew on Linux", fakeSystem(nil, "/home/linuxbrew/.linuxbrew/Caskroom/kubeglass/1.0.1/kubeglass", nil, "linux", "amd64"), MethodHomebrew},
		{"Homebrew's formula on a Mac", fakeSystem(nil, "/opt/homebrew/Cellar/kubeglass/1.1.0/bin/kubeglass", nil, "darwin", "arm64"), MethodHomebrew},
		{"Homebrew's formula on Linux", fakeSystem(nil, "/home/linuxbrew/.linuxbrew/Cellar/kubeglass/1.1.0/bin/kubeglass", nil, "linux", "amd64"), MethodHomebrew},
		{"the Helm chart", fakeSystem(map[string]string{EnvHelmRelease: "kubeglass", EnvHelmNamespace: "tools", envInContainer: "1", "KUBERNETES_SERVICE_HOST": "10.0.0.1"}, "/kubeglass", nil, "linux", "amd64"), MethodHelm},
		{"the image in a cluster without the chart", fakeSystem(map[string]string{envInContainer: "1", "KUBERNETES_SERVICE_HOST": "10.0.0.1"}, "/kubeglass", nil, "linux", "amd64"), MethodKubernetes},
		{"the image with Docker", fakeSystem(map[string]string{envInContainer: "1"}, "/kubeglass", nil, "linux", "arm64"), MethodDocker},
		{"a deb", fakeSystem(nil, "/usr/bin/kubeglass", map[string]string{"/var/lib/dpkg/info/kubeglass.list": ""}, "linux", "amd64"), MethodDeb},
		{"an apk", fakeSystem(nil, "/usr/bin/kubeglass", map[string]string{"/lib/apk/db/installed": "C:Q1abc=\nP:musl\nV:1.2\n\nC:Q1def=\nP:kubeglass\nV:1.0.1\n"}, "linux", "amd64"), MethodAPK},
		{"an rpm", fakeSystem(nil, "/usr/bin/kubeglass", map[string]string{"/usr/bin/rpm": ""}, "linux", "arm64"), MethodRPM},
		{"an archive", fakeSystem(nil, "/home/me/bin/kubeglass", nil, "linux", "amd64"), MethodBinary},
		{"on Windows", fakeSystem(nil, `C:\Tools\kubeglass.exe`, nil, "windows", "amd64"), MethodBinary},
		// A name the chart wouldn't send isn't put in a command.
		{"a release name that isn't one", fakeSystem(map[string]string{EnvHelmRelease: "kg; rm -rf /", EnvHelmNamespace: "tools", envInContainer: "1", "KUBERNETES_SERVICE_HOST": "10.0.0.1"}, "/kubeglass", nil, "linux", "amd64"), MethodKubernetes},
		// Another package whose name starts the same isn't KubeGlass's.
		{"an apk database without kubeglass", fakeSystem(nil, "/usr/bin/kubeglass", map[string]string{"/lib/apk/db/installed": "P:kubeglass-extras\n"}, "linux", "amd64"), MethodBinary},
	}
	for _, tc := range cases {
		if got := Detect(tc.sys).Method; got != tc.want {
			t.Errorf("%s: method %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestInstallFor(t *testing.T) {
	t.Parallel()
	const dl = "https://github.com/kubeglass/kubeglass/releases/download/v1.0.2/"
	cases := []struct {
		name string
		d    Detected
		want Install
	}{
		{"Homebrew", Detected{Method: MethodHomebrew, GOOS: "darwin", GOARCH: "arm64"}, Install{
			Commands: []string{"brew upgrade kubeglass/tap/kubeglass"},
		}},
		{"Helm", Detected{Method: MethodHelm, HelmRelease: "kg", HelmNamespace: "tools", GOOS: "linux", GOARCH: "amd64"}, Install{
			Commands: []string{"helm upgrade kg oci://ghcr.io/kubeglass/charts/kubeglass --namespace tools --version 1.0.2 --reset-then-reuse-values"},
		}},
		{"Docker", Detected{Method: MethodDocker, GOOS: "linux", GOARCH: "amd64"}, Install{
			Commands: []string{"docker pull ghcr.io/kubeglass/kubeglass:latest"}, Image: "ghcr.io/kubeglass/kubeglass:1.0.2",
		}},
		{"the image in a cluster", Detected{Method: MethodKubernetes, GOOS: "linux", GOARCH: "arm64"}, Install{
			Image: "ghcr.io/kubeglass/kubeglass:1.0.2",
		}},
		{"a deb", Detected{Method: MethodDeb, GOOS: "linux", GOARCH: "arm64"}, Install{
			File: "kubeglass_1.0.2_arm64.deb", DownloadURL: dl + "kubeglass_1.0.2_arm64.deb",
			Commands: []string{"curl -fLO " + dl + "kubeglass_1.0.2_arm64.deb", "sudo apt install ./kubeglass_1.0.2_arm64.deb"},
		}},
		{"an rpm", Detected{Method: MethodRPM, GOOS: "linux", GOARCH: "amd64"}, Install{
			File: "kubeglass-1.0.2-1.x86_64.rpm", DownloadURL: dl + "kubeglass-1.0.2-1.x86_64.rpm",
			Commands: []string{"curl -fLO " + dl + "kubeglass-1.0.2-1.x86_64.rpm", "sudo rpm -U kubeglass-1.0.2-1.x86_64.rpm"},
		}},
		{"an apk", Detected{Method: MethodAPK, GOOS: "linux", GOARCH: "arm64"}, Install{
			File: "kubeglass_1.0.2_aarch64.apk", DownloadURL: dl + "kubeglass_1.0.2_aarch64.apk",
			Commands: []string{"curl -fLO " + dl + "kubeglass_1.0.2_aarch64.apk", "sudo apk add --allow-untrusted ./kubeglass_1.0.2_aarch64.apk"},
		}},
		{"an archive on a Mac", Detected{Method: MethodBinary, GOOS: "darwin", GOARCH: "amd64"}, Install{
			File: "kubeglass_1.0.2_darwin_amd64.tar.gz", DownloadURL: dl + "kubeglass_1.0.2_darwin_amd64.tar.gz",
		}},
		{"a zip on Windows", Detected{Method: MethodBinary, GOOS: "windows", GOARCH: "arm64"}, Install{
			File: "kubeglass_1.0.2_windows_arm64.zip", DownloadURL: dl + "kubeglass_1.0.2_windows_arm64.zip",
		}},
		// No release file for this system: the release page and the docs.
		{"a system the release has no file for", Detected{Method: MethodBinary, GOOS: "freebsd", GOARCH: "amd64"}, Install{}},
		{"an architecture the release has no file for", Detected{Method: MethodDeb, GOOS: "linux", GOARCH: "riscv64"}, Install{}},
	}
	for _, tc := range cases {
		tc.want.Method = tc.d.Method
		tc.want.DocsURL = DocsURL
		tc.want.ReleaseURL = "https://github.com/kubeglass/kubeglass/releases/tag/v1.0.2"
		if got := tc.d.For("1.0.2"); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s:\n got %+v\nwant %+v", tc.name, got, tc.want)
		}
	}

	// Before a check has worked, only the method and the docs.
	if got := (Detected{Method: MethodHomebrew}).For(""); !reflect.DeepEqual(got, Install{Method: MethodHomebrew, DocsURL: DocsURL}) {
		t.Errorf("no version: %+v", got)
	}
}

// The release's file names come from .goreleaser.yml; check them against
// the names v1.0.1 was published with.
func TestFileNamesMatchAPublishedRelease(t *testing.T) {
	t.Parallel()
	published := map[string]bool{
		"kubeglass-1.0.1-1.aarch64.rpm": true, "kubeglass-1.0.1-1.x86_64.rpm": true,
		"kubeglass_1.0.1_aarch64.apk": true, "kubeglass_1.0.1_x86_64.apk": true,
		"kubeglass_1.0.1_amd64.deb": true, "kubeglass_1.0.1_arm64.deb": true,
		"kubeglass_1.0.1_darwin_amd64.tar.gz": true, "kubeglass_1.0.1_darwin_arm64.tar.gz": true,
		"kubeglass_1.0.1_linux_amd64.tar.gz": true, "kubeglass_1.0.1_linux_arm64.tar.gz": true,
		"kubeglass_1.0.1_windows_amd64.zip": true, "kubeglass_1.0.1_windows_arm64.zip": true,
	}
	for _, m := range []string{MethodDeb, MethodRPM, MethodAPK, MethodBinary} {
		for _, goos := range []string{"linux", "darwin", "windows"} {
			if m != MethodBinary && goos != "linux" {
				continue
			}
			for _, arch := range []string{"amd64", "arm64"} {
				f := Detected{Method: m, GOOS: goos, GOARCH: arch}.file("1.0.1")
				if !published[f] {
					t.Errorf("%s on %s/%s: %q isn't a file v1.0.1 has", m, goos, arch, f)
				}
			}
		}
	}
}

// The formula in homebrew/core upgrades by its short name; the tap's cask
// needs its full name, and each copy's dialog names the one it came from.
func TestHomebrewUpgradeCommand(t *testing.T) {
	t.Parallel()
	for exe, want := range map[string]string{
		"/opt/homebrew/Cellar/kubeglass/1.1.0/bin/kubeglass":            "brew upgrade kubeglass",
		"/usr/local/Cellar/kubeglass/1.1.0/bin/kubeglass":               "brew upgrade kubeglass",
		"/opt/homebrew/Caskroom/kubeglass/1.1.0/kubeglass":              "brew upgrade kubeglass/tap/kubeglass",
		"/home/linuxbrew/.linuxbrew/Caskroom/kubeglass/1.1.0/kubeglass": "brew upgrade kubeglass/tap/kubeglass",
	} {
		got := Detect(fakeSystem(nil, exe, nil, "darwin", "arm64")).For("1.2.0").Commands
		if !reflect.DeepEqual(got, []string{want}) {
			t.Errorf("%s: commands %q, want %q", exe, got, want)
		}
	}
}
