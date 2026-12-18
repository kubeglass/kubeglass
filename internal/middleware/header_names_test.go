// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"testing"
)

// A header carries a name as it is, or percent-encoded UTF-8 after
// UTF-8” (RFC 8187) when HTTP can't carry it: browsers send only Latin-1
// in a header, so a cluster called 本番 or café goes encoded. An encoding
// that doesn't decode to UTF-8 names nothing.
func TestHeaderName(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		value, want string
		ok          bool
	}{
		{"prod", "prod", true},
		{" prod\t", "prod", true},
		{"a+b", "a+b", true},
		{"100%", "100%", true},
		{"UTF-8''%E6%9C%AC%E7%95%AA", "本番", true},
		{"utf-8''caf%C3%A9-prod", "café-prod", true},
		{"UTF-8''my%20cluster%20", "my cluster ", true},
		{"UTF-8''a+b", "a+b", true},
		// An encoded name keeps the spaces at its ends.
		{"UTF-8''%20prod%20", " prod ", true},
		{"UTF-8''%ZZ", "", false},
		{"UTF-8''%FF", "", false},
		// A control character isn't a name, encoded or not.
		{"UTF-8''bad%0Aname", "", false},
		{"UTF-8''alice%0D%0AX-Evil:%201", "", false},
		{"UTF-8''%1B%5B2J", "", false},
	} {
		got, ok := HeaderName(tc.value)
		if got != tc.want || ok != tc.ok {
			t.Errorf("HeaderName(%q) = %q, %v; want %q, %v", tc.value, got, ok, tc.want, tc.ok)
		}
	}
}

// A list of names is comma-separated; encoded, each name is, so a comma in
// one is %2C. Values may repeat.
func TestHeaderNames(t *testing.T) {
	t.Parallel()
	got, ok := HeaderNames([]string{"devs, viewers", "UTF-8''dev%2Cops,%E9%96%8B%E7%99%BA", ""})
	if want := []string{"devs", "viewers", "dev,ops", "開発"}; !ok || !slices.Equal(got, want) {
		t.Errorf("HeaderNames = %q, %v; want %q", got, ok, want)
	}
	if _, ok := HeaderNames([]string{"UTF-8''%E9%96"}); ok {
		t.Error("a list with a name that doesn't decode to UTF-8 should name nothing")
	}
	if _, ok := HeaderNames([]string{"UTF-8''devs,a%0Db"}); ok {
		t.Error("a list with a control character in a name should name nothing")
	}
	// An encoded group keeps the spaces at its ends, as an encoded user does.
	if got, ok := HeaderNames([]string{"UTF-8''%20devs%20,,x"}); !ok || !slices.Equal(got, []string{" devs ", "x"}) {
		t.Errorf("HeaderNames = %q, %v; want [\" devs \" x]", got, ok)
	}
}

// A request names a cluster whose name a header can't carry as it is, and
// both a socket's header and its parameter can name the same one.
func TestRequestedCluster_DecodesAnEncodedName(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil)
	req.Header.Set(HeaderCluster, "UTF-8''%E6%9C%AC%E7%95%AA")
	if got := RequestedCluster(req); got != "本番" {
		t.Errorf("RequestedCluster = %q, want 本番", got)
	}
	if err := ClusterConflict(req); err != nil {
		t.Errorf("ClusterConflict: %v", err)
	}

	ws := httptest.NewRequest(http.MethodGet, "/ws/exec?cluster=%E6%9C%AC%E7%95%AA", nil)
	ws.Header.Set(HeaderCluster, "UTF-8''%E6%9C%AC%E7%95%AA")
	if err := ClusterConflict(ws); err != nil {
		t.Errorf("a socket naming 本番 in its header and its parameter: %v", err)
	}

	// A URL carries a name as it is: " prod " isn't prod.
	padded := httptest.NewRequest(http.MethodGet, "/ws/exec?cluster=%20prod%20", nil)
	if got := RequestedCluster(padded); got != " prod " {
		t.Errorf("a socket's cluster parameter = %q, want \" prod \"", got)
	}
}

// A cluster header that doesn't decode is refused, not read as a name.
func TestClusterConflict_RefusesAnUndecodableName(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil)
	req.Header.Set(HeaderCluster, "UTF-8''%ZZ")
	if err := ClusterConflict(req); err == nil {
		t.Error("ClusterConflict = nil, want an error for a cluster header that doesn't decode")
	}
}

// Act As takes a user and groups whose names a header can't carry as they
// are, a comma inside a group's name among them; one that doesn't decode
// is refused.
func TestImpersonationMiddleware_DecodesEncodedNames(t *testing.T) {
	t.Parallel()
	var info *ImpersonationInfo
	handler := ImpersonationMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		info = GetImpersonation(r.Context())
		w.WriteHeader(http.StatusOK)
	}))
	serve := func(user, groups string) int {
		info = nil
		req := httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil)
		req = req.WithContext(context.WithValue(req.Context(), ContextKeyUserID, "admin@example.com"))
		req.Header.Set("X-Impersonate-User", user)
		req.Header.Set("X-Impersonate-Group", groups)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec.Code
	}

	if code := serve("UTF-8''%E5%B1%B1%E7%94%B0", "UTF-8''dev%2Cops,%E9%96%8B%E7%99%BA"); code != http.StatusOK {
		t.Fatalf("encoded names: HTTP %d", code)
	}
	if info == nil || info.User != "山田" || !slices.Equal(info.Groups, []string{"dev,ops", "開発"}) {
		t.Errorf("acting as %+v, want 山田 in [dev,ops 開発]", info)
	}
	// A socket names them in its URL, a group with a comma in it encoded.
	ws := httptest.NewRequest(http.MethodGet, "/ws/exec?as=%E5%B1%B1%E7%94%B0&asGroup="+url.QueryEscape("UTF-8''dev%2Cops")+"&asGroup=viewers", nil)
	ws = ws.WithContext(context.WithValue(ws.Context(), ContextKeyUserID, "admin@example.com"))
	info = nil
	handler.ServeHTTP(httptest.NewRecorder(), ws)
	if info == nil || info.User != "山田" || !slices.Equal(info.Groups, []string{"dev,ops", "viewers"}) {
		t.Errorf("a socket acting as %+v, want 山田 in [dev,ops viewers]", info)
	}

	if code := serve("UTF-8''alice%0D%0AX-Evil:%201", ""); code != http.StatusBadRequest {
		t.Errorf("a user with a CR LF in it: HTTP %d, want 400", code)
	}
	if code := serve("UTF-8''%ZZ", ""); code != http.StatusBadRequest {
		t.Errorf("a user that doesn't decode: HTTP %d, want 400", code)
	}
	if code := serve("alice", "UTF-8''%FF"); code != http.StatusBadRequest {
		t.Errorf("a group that doesn't decode: HTTP %d, want 400", code)
	}
}
