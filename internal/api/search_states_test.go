// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// The palette's rows say a pod is "Crash-looping" or "Init container
// failing", in the web's words, while the search knew only kubectl's
// STATUS and the problem's code: typing what a row says found nothing.
func TestSearchFindsStatesByTheWordsTheRowsShow(t *testing.T) {
	setup := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "setup-1", Namespace: "shop", UID: "u-setup"},
		Spec:       corev1.PodSpec{InitContainers: []corev1.Container{{Name: "migrate", Image: "busybox"}}, Containers: []corev1.Container{{Name: "app", Image: "busybox"}}},
		Status: corev1.PodStatus{Phase: corev1.PodPending, InitContainerStatuses: []corev1.ContainerStatus{{
			Name: "migrate", State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 3}},
		}}},
	}
	_, router := testAPIRouter(t, append(searchFixtures(), setup)...)
	for query, want := range map[string]string{
		"crash-looping":          "Pod/web-7d9-abc",
		"Crash-looping":          "Pod/web-7d9-abc",
		"crashloop":              "Pod/web-7d9-abc",
		"init container failing": "Pod/setup-1",
		"InitFailing":            "Pod/setup-1",
		"scaled to zero":         "Deployment/web",
	} {
		var got []string
		// The cache loads on first use; a search waits a little for each kind.
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(50 * time.Millisecond) {
			got = names(search(t, router, fmt.Sprintf(`{"query":%q}`, query)))
			if slices.Contains(got, want) || time.Now().After(deadline) {
				break
			}
		}
		if !slices.Contains(got, want) {
			t.Errorf("%q: %v, want %s among them", query, got, want)
		}
	}
}

// stateWords are the web's English words for each problem and state: the
// web shows podProblem.short and objectState from its en.json.
func TestStateWordsAreTheWebsWords(t *testing.T) {
	raw, err := os.ReadFile("../../web/src/i18n/locales/en.json")
	if os.IsNotExist(err) {
		t.Skip("no web sources here")
	}
	if err != nil {
		t.Fatal(err)
	}
	var en struct {
		PodProblem struct {
			Short map[string]string `json:"short"`
		} `json:"podProblem"`
		ObjectState map[string]string `json:"objectState"`
	}
	if err := json.Unmarshal(raw, &en); err != nil {
		t.Fatal(err)
	}
	placeholder := regexp.MustCompile(`\s*\{\{\w+\}\}\s*`)
	want := map[string]string{}
	for code, text := range en.PodProblem.Short {
		want[code] = strings.ToLower(strings.TrimSpace(placeholder.ReplaceAllString(text, " ")))
	}
	for state, text := range en.ObjectState {
		if !strings.EqualFold(state, text) {
			want[state] = strings.ToLower(text)
		}
	}
	for code, words := range want {
		if stateWords[code] != words {
			t.Errorf("%s: %q, the web says %q", code, stateWords[code], words)
		}
	}
	for code := range stateWords {
		if _, ok := want[code]; !ok {
			t.Errorf("%s: the web has no words for it", code)
		}
	}
}
