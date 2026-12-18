// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import "regexp"

// urlUserinfo matches the user and password of a URL in text, as in
// "failed to fetch https://ci:s3cret@charts.example.com/index.yaml : 401":
// Helm keeps a repository URL's userinfo in the URLs its errors name.
var urlUserinfo = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://)[^/?#\s"'@]*@`)

// withoutCredentials is s with the user and password of every URL in it
// taken out, for an error that goes into a log or an answer.
func withoutCredentials(s string) string {
	return urlUserinfo.ReplaceAllString(s, "$1")
}

// credentialFreeError is an error whose message names URLs without their
// credentials; errors.Is and errors.As still see the error it wraps.
type credentialFreeError struct{ err error }

func (e credentialFreeError) Error() string { return withoutCredentials(e.err.Error()) }
func (e credentialFreeError) Unwrap() error { return e.err }

// noCredentials is err for a log: its message names URLs without their
// credentials. It is nil for a nil err.
func noCredentials(err error) error {
	if err == nil {
		return nil
	}
	return credentialFreeError{err}
}
