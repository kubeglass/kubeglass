// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

//
// This builder replaces hand-rolled fmt.Sprintf PromQL string construction
// with a fluent API that automatically escapes label values and produces
// syntactically valid PromQL.
//
// All label values are escaped via EscapePromQLLabel before embedding.

import (
	"fmt"
	"regexp"
)

// validMetricName matches valid Prometheus metric names per the data model:
// [a-zA-Z_:][a-zA-Z0-9_:]*
var validMetricName = regexp.MustCompile(`^[a-zA-Z_:][a-zA-Z0-9_:]*$`)

// PromQL starts building a PromQL query for the given metric name.
// The metric name is validated against Prometheus naming conventions to
// prevent PromQL injection. Panics on invalid names - callers pass
// compile-time constants, not user input.
func PromQL(metric string) *PromQLSelector {
	if !validMetricName.MatchString(metric) {
		panic(fmt.Sprintf("promql_builder: invalid metric name: %q", metric))
	}
	return &PromQLSelector{metric: metric}
}

// PromQLSelector builds a PromQL instant vector selector.
type PromQLSelector struct {
	metric   string
	matchers []string
}

// Where adds an equality matcher (label="value") to the selector.
// The value is automatically escaped.
func (s *PromQLSelector) Where(label, value string) *PromQLSelector {
	s.matchers = append(s.matchers, fmt.Sprintf(`%s="%s"`, label, EscapePromQLLabel(value)))
	return s
}

// WhereNot adds a non-equality matcher (label!="value") to the selector.
func (s *PromQLSelector) WhereNot(label, value string) *PromQLSelector {
	s.matchers = append(s.matchers, fmt.Sprintf(`%s!="%s"`, label, EscapePromQLLabel(value)))
	return s
}

// WhereIf adds an equality matcher only if value is non-empty.
func (s *PromQLSelector) WhereIf(label, value string) *PromQLSelector {
	if value != "" {
		return s.Where(label, value)
	}
	return s
}

// Matches adds a regular-expression matcher (label=~"regex"). Prometheus
// anchors the expression at both ends. The caller builds regex from names
// it has validated; here it is only escaped as a string.
func (s *PromQLSelector) Matches(label, regex string) *PromQLSelector {
	s.matchers = append(s.matchers, fmt.Sprintf(`%s=~"%s"`, label, EscapePromQLLabel(regex)))
	return s
}

// Build returns the PromQL selector string: metric{matchers...}
func (s *PromQLSelector) Build() string {
	if len(s.matchers) == 0 {
		return s.metric
	}
	result := s.metric + "{"
	for i, m := range s.matchers {
		if i > 0 {
			result += ","
		}
		result += m
	}
	result += "}"
	return result
}

// Rate wraps the selector in a rate() function with the given duration.
// Example: rate(metric{...}[5m])
func (s *PromQLSelector) Rate(duration string) string {
	return "rate(" + s.Build() + "[" + duration + "])"
}

// SumBy wraps the selector (or a sub-expression) in sum by (labels) (...).
func SumBy(labels []string, expr string) string {
	return fmt.Sprintf("sum by (%s) (%s)", joinLabels(labels), expr)
}

// Sum wraps an expression in sum(...).
func Sum(expr string) string {
	return "sum(" + expr + ")"
}

func joinLabels(labels []string) string {
	result := ""
	for i, l := range labels {
		if i > 0 {
			result += ", "
		}
		result += l
	}
	return result
}
