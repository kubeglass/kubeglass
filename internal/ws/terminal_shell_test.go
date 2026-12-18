// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/tools/remotecommand"
	utilexec "k8s.io/client-go/util/exec"
)

func TestMissingBinary(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name, output, err, binary string
		want                      bool
	}{
		{"runc in PATH", `OCI runtime exec failed: exec failed: unable to start container process: exec: "sh": executable file not found in $PATH: unknown`, "command terminated with exit code 127", "sh", true},
		{"runc absolute", `OCI runtime exec failed: exec failed: unable to start container process: exec: "/bin/bash": stat /bin/bash: no such file or directory: unknown`, "command terminated with exit code 127", "/bin/bash", true},
		{"in the error", "", `exec failed: exec: "env": executable file not found in $PATH`, "env", true},
		{"another program missing", `exec: "env": executable file not found in $PATH`, "", "/bin/sh", false},
		{"the shell exited 127", "", "command terminated with exit code 127", "/bin/sh", false},
		{"not running", "", "container not found (\"app\")", "/bin/sh", false},
	}
	for _, c := range cases {
		var err error
		if c.err != "" {
			err = errors.New(c.err)
		}
		if got := missingBinary(err, c.output, c.binary); got != c.want {
			t.Errorf("%s: missingBinary = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestProbeOutcomeOf(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		err  error
		out  string
		want probeOutcome
	}{
		{"ran", nil, "", shellFound},
		// Without a TTY the runtime only says 127.
		{"not there", utilexec.CodeExitError{Err: errors.New("command terminated with exit code 127"), Code: 127}, "", shellMissing},
		{"not executable", utilexec.CodeExitError{Err: errors.New("command terminated with exit code 126"), Code: 126}, "", shellMissing},
		{"said so", errors.New("stream error"), `exec: "/bin/sh": stat /bin/sh: no such file or directory`, shellMissing},
		{"another exit", utilexec.CodeExitError{Err: errors.New("command terminated with exit code 1"), Code: 1}, "", shellUnknown},
		{"forbidden", errors.New(`pods "p" is forbidden: User "u" cannot create resource "pods/exec"`), "", shellUnknown},
	}
	for _, c := range cases {
		if got := probeOutcomeOf(c.err, c.out, "/bin/sh"); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

// twoStreamExecutor answers an exec as client-go does over SPDY: it
// copies stdout and stderr in goroutines of their own, a line at a time,
// and returns err when both are done.
type twoStreamExecutor struct {
	stdout, stderr string
	err            error
}

func (e twoStreamExecutor) Stream(o remotecommand.StreamOptions) error {
	return e.StreamWithContext(context.Background(), o)
}

func (e twoStreamExecutor) StreamWithContext(_ context.Context, o remotecommand.StreamOptions) error {
	var wg sync.WaitGroup
	copyLines := func(w io.Writer, text string) {
		wg.Go(func() {
			for _, line := range strings.SplitAfter(text, "\n") {
				_, _ = io.WriteString(w, line)
			}
		})
	}
	copyLines(o.Stdout, e.stdout)
	copyLines(o.Stderr, e.stderr)
	wg.Wait()
	return e.err
}

// The probe gives client-go a writer for each stream, which it writes from
// two goroutines, and reads what either said.
func TestRunShellProbeReadsBothStreams(t *testing.T) {
	t.Parallel()
	missing := `OCI runtime exec failed: exec failed: unable to start container process: exec: "/bin/bash": stat /bin/bash: no such file or directory: unknown` + "\n"
	noise := strings.Repeat("a line on stdout\n", 50)
	for name, c := range map[string]struct {
		exec twoStreamExecutor
		want probeOutcome
	}{
		"ran":                  {twoStreamExecutor{stdout: noise, stderr: noise}, shellFound},
		"said so on stderr":    {twoStreamExecutor{stdout: noise, stderr: noise + missing, err: errors.New("stream error")}, shellMissing},
		"said so on stdout":    {twoStreamExecutor{stdout: missing + noise, stderr: noise, err: errors.New("stream error")}, shellMissing},
		"another error":        {twoStreamExecutor{stdout: noise, stderr: noise, err: errors.New("stream error")}, shellUnknown},
		"exited 127, said not": {twoStreamExecutor{stdout: noise, stderr: noise, err: utilexec.CodeExitError{Err: errors.New("command terminated with exit code 127"), Code: 127}}, shellMissing},
	} {
		got, err := runShellProbe(context.Background(), c.exec, "app", "/bin/bash")
		if got != c.want || err != nil {
			t.Errorf("%s: %v, %v; want %v", name, got, err, c.want)
		}
	}
}

func TestPickShell(t *testing.T) {
	t.Parallel()
	probeWith := func(outcomes map[string]probeOutcome) shellProbe {
		return func(_ context.Context, shell string) (probeOutcome, error) { return outcomes[shell], nil }
	}
	cases := []struct {
		name     string
		outcomes map[string]probeOutcome
		want     string
		noShell  bool
	}{
		{"bash first", map[string]probeOutcome{"/bin/bash": shellFound, "/bin/sh": shellFound, "/bin/ash": shellFound}, "/bin/bash", false},
		{"alpine", map[string]probeOutcome{"/bin/bash": shellMissing, "/bin/sh": shellFound, "/bin/ash": shellFound}, "/bin/sh", false},
		{"ash only", map[string]probeOutcome{"/bin/bash": shellMissing, "/bin/sh": shellMissing, "/bin/ash": shellFound}, "/bin/ash", false},
		{"scratch image", map[string]probeOutcome{"/bin/bash": shellMissing, "/bin/sh": shellMissing, "/bin/ash": shellMissing}, "", true},
		// Some probes couldn't tell (not running, forbidden): the exec says why.
		{"cannot tell", map[string]probeOutcome{"/bin/bash": shellMissing, "/bin/sh": shellUnknown, "/bin/ash": shellMissing}, "/bin/sh", false},
		{"probe panicked", map[string]probeOutcome{}, "/bin/sh", false},
	}
	for _, c := range cases {
		probe := probeWith(c.outcomes)
		if c.name == "probe panicked" {
			probe = func(context.Context, string) (probeOutcome, error) { panic("boom") }
		}
		got, err := pickShell(context.Background(), probe)
		var noShell *NoShellError
		if c.noShell != errors.As(err, &noShell) {
			t.Errorf("%s: err = %v, want no shell %v", c.name, err, c.noShell)
		}
		if got != c.want {
			t.Errorf("%s: shell = %q, want %q", c.name, got, c.want)
		}
	}
}

// Probes the cluster refused: the refusal is the answer, unless a shell
// ran or every one is missing.
func TestPickShellReturnsTheRefusal(t *testing.T) {
	t.Parallel()
	gone := &ExecRefusedError{Code: RefusedPodNotFound, Message: "the pod doesn't exist any more"}
	probe := func(outcomes map[string]probeOutcome) shellProbe {
		return func(_ context.Context, shell string) (probeOutcome, error) {
			if o, ok := outcomes[shell]; ok {
				return o, nil
			}
			return shellUnknown, gone
		}
	}
	if shell, err := pickShell(context.Background(), probe(nil)); shell != "" || !errors.Is(err, gone) {
		t.Errorf("all refused: %q, %v; want the refusal", shell, err)
	}
	if shell, err := pickShell(context.Background(), probe(map[string]probeOutcome{"/bin/bash": shellMissing})); shell != "" || !errors.Is(err, gone) {
		t.Errorf("bash missing, the others refused: %q, %v; want the refusal", shell, err)
	}
	if shell, err := pickShell(context.Background(), probe(map[string]probeOutcome{"/bin/ash": shellFound})); shell != "/bin/ash" || err != nil {
		t.Errorf("ash ran: %q, %v", shell, err)
	}
}

func TestNoShellErrorSaysWhich(t *testing.T) {
	t.Parallel()
	if msg := (&NoShellError{}).Error(); !strings.Contains(msg, "/bin/sh") {
		t.Errorf("message %q doesn't say what was looked for", msg)
	}
	if msg := (&NoShellError{Shell: "bash"}).Error(); msg != "the container's image has no bash" {
		t.Errorf("message %q", msg)
	}
}

func TestWithEnvRunsTheCommandThroughItsShell(t *testing.T) {
	t.Parallel()
	env := map[string]string{
		"KUBEGLASS_CONTEXT": "arn:aws:eks:us-east-1:1:cluster/it's mine",
		"KUBEGLASS_CLUSTER": "prod $HOME `x`",
		"bad-name":          "skipped",
	}
	cmd := withEnv([]string{"/bin/sh", "-c", `printf '%s|%s|%s' "$KUBEGLASS_CONTEXT" "$KUBEGLASS_CLUSTER" "$0"`}, env)
	if cmd[0] != "/bin/sh" || cmd[1] != "-c" || strings.Contains(cmd[2], "bad-name") {
		t.Fatalf("command = %q", cmd)
	}
	if _, err := exec.LookPath("/bin/sh"); err != nil {
		t.Skip("no /bin/sh here")
	}
	out, err := exec.CommandContext(context.Background(), cmd[0], cmd[1:]...).Output()
	if err != nil {
		t.Fatalf("run %q: %v", cmd, err)
	}
	if want := "arn:aws:eks:us-east-1:1:cluster/it's mine|prod $HOME `x`|/bin/sh"; string(out) != want {
		t.Errorf("output %q, want %q", out, want)
	}
}

func TestWithEnvLeavesOtherCommandsAlone(t *testing.T) {
	t.Parallel()
	env := map[string]string{"KUBEGLASS_CONTEXT": "prod"}
	for _, cmd := range [][]string{{"/app/server", "--help"}, {"env"}, {}} {
		if got := withEnv(cmd, env); strings.Join(got, " ") != strings.Join(cmd, " ") {
			t.Errorf("withEnv(%q) = %q, want it unchanged", cmd, got)
		}
	}
	if got := withEnv([]string{"bash"}, nil); len(got) != 1 {
		t.Errorf("without variables: %q", got)
	}
	if got := withEnv([]string{"bash"}, map[string]string{"1bad": "x"}); len(got) != 1 {
		t.Errorf("with only invalid names: %q", got)
	}
}

func TestDefaultContainerOf(t *testing.T) {
	t.Parallel()
	pod := func(annotation string, names ...string) *corev1.Pod {
		p := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Annotations: map[string]string{}}}
		if annotation != "" {
			p.Annotations[defaultContainerAnnotation] = annotation
		}
		for _, n := range names {
			p.Spec.Containers = append(p.Spec.Containers, corev1.Container{Name: n})
		}
		return p
	}
	cases := []struct {
		name string
		pod  *corev1.Pod
		want string
	}{
		{"annotation", pod("nginx", "sidecar", "nginx"), "nginx"},
		{"no annotation", pod("", "sidecar", "nginx"), "sidecar"},
		{"annotation names no container", pod("gone", "sidecar", "nginx"), "sidecar"},
		{"no containers", pod(""), ""},
	}
	for _, c := range cases {
		if got := defaultContainerOf(c.pod); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
	debug := pod("debugger-1", "app")
	debug.Spec.EphemeralContainers = []corev1.EphemeralContainer{{EphemeralContainerCommon: corev1.EphemeralContainerCommon{Name: "debugger-1"}}}
	if got := defaultContainerOf(debug); got != "debugger-1" {
		t.Errorf("ephemeral default: %q", got)
	}
}

// endedSession runs a terminal session on a WebSocket pair, lets it send the
// no-shell error and End it with runErr, and returns what the browser read:
// the messages, then the close code.
func endedSession(t *testing.T, runErr error, clientSends bool) ([]Message, int) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub := NewHub(ctx)
	t.Cleanup(func() { hub.CloseAll() })

	ended := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		suppressCloseLog(c)
		ts := NewTerminalSession("end-test", c, hub, TerminalSessionConfig{Namespace: "default", PodName: "p", ContainerName: "app"}, nil, "anon", "pod-exec")
		go ts.readPump(ctx)
		// What the browser sent before the session ended is still unread.
		time.Sleep(50 * time.Millisecond)
		if runErr != nil {
			ts.sendNoShell(runErr)
		}
		ts.End(runErr)
		_ = c.Close()
		close(ended)
	}))
	defer srv.Close()

	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
	if clientSends {
		_ = conn.WriteJSON(map[string]any{"type": MessageTypeTerminalResize, "payload": map[string]int{"cols": 80, "rows": 24}})
	}
	var msgs []Message
	code := 0
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			var ce *websocket.CloseError
			if errors.As(err, &ce) {
				code = ce.Code
			}
			break
		}
		var m Message
		if json.Unmarshal(data, &m) == nil {
			msgs = append(msgs, m)
		}
	}
	<-ended
	return msgs, code
}

func TestEndSaysThereIsNoShell(t *testing.T) {
	t.Parallel()
	msgs, code := endedSession(t, &NoShellError{}, true)
	if code != CloseNoShell {
		t.Errorf("close code %d, want %d", code, CloseNoShell)
	}
	if len(msgs) != 1 || msgs[0].Type != MessageTypeError {
		t.Fatalf("messages %+v, want one error", msgs)
	}
	var p struct{ Code, Shell, Container, Message string }
	if err := json.Unmarshal(msgs[0].Payload, &p); err != nil {
		t.Fatal(err)
	}
	if p.Code != "no_shell" || p.Container != "app" || p.Shell != "" || p.Message == "" {
		t.Errorf("payload %+v", p)
	}
}

func TestEndCodes(t *testing.T) {
	t.Parallel()
	if _, code := endedSession(t, nil, true); code != websocket.CloseNormalClosure {
		t.Errorf("a shell that exited: close code %d, want 1000", code)
	}
	if _, code := endedSession(t, errors.New("exec stream: container not found"), false); code != websocket.CloseInternalServerErr {
		t.Errorf("an exec that failed: close code %d, want 1011", code)
	}
}

// A pod shell's prompt variables both name the shell's context, also when
// the terminal didn't name its cluster (the browser names it only for a
// terminal on another cluster than the tab's).
func TestAPodShellNamesItsClusterForThePrompt(t *testing.T) {
	t.Parallel()
	if env := shellEnv(""); env != nil {
		t.Errorf("without a context: %v, want no variables", env)
	}
	if _, err := exec.LookPath("/bin/sh"); err != nil {
		t.Skip("no /bin/sh here")
	}
	cmd := withEnv([]string{"/bin/sh", "-c", `printf '%s|%s' "$KUBEGLASS_CONTEXT" "$KUBEGLASS_CLUSTER"`}, shellEnv("kind-dev"))
	out, err := exec.CommandContext(context.Background(), cmd[0], cmd[1:]...).Output()
	if err != nil {
		t.Fatalf("run %q: %v", cmd, err)
	}
	if want := "kind-dev|kind-dev"; string(out) != want {
		t.Errorf("output %q, want %q", out, want)
	}
}
