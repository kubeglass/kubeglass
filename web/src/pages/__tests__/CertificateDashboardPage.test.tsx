// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CertFilters, CertInfo } from "@/hooks/resources/useCertificates";
import { ApiError } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";

const { query, useCertificates, table } = vi.hoisted(() => {
  const query = { current: {} as Record<string, unknown> };
  // expanded: render each row's expanded part under it.
  return { query, useCertificates: vi.fn((_filters: unknown) => query.current), table: { expanded: false } };
});

vi.mock("@/hooks/resources/useCertificates", () => ({ useCertificates }));

vi.mock("@/components/shared/PageScaffold", () => ({
  PageScaffold: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/data-list/DataTable", () => ({
  // A cell is one line, as DataList's are, unless its column wraps.
  DataTable: <T,>({ data, columns, statusAccessor, renderExpandedRow }: { data: T[]; columns: { key: string; wrap?: boolean; render: (row: T) => ReactNode }[]; statusAccessor?: (row: T) => string; renderExpandedRow?: (row: T) => ReactNode }) => (
    <>
      <table>
        <tbody>
          {data.map((row, i) => (
            <tr key={i}>
              {columns.map((c) => <td key={c.key} className={c.wrap ? undefined : "whitespace-nowrap"}>{c.render(row)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {table.expanded && data.map((row, i) => <section key={i} aria-label={`expanded ${i}`}>{renderExpandedRow?.(row)}</section>)}
      <p data-testid="status-counts">{data.map((row) => statusAccessor?.(row)).join(", ")}</p>
    </>
  ),
}));

import CertificateDashboardPage from "../CertificateDashboardPage";

const pending: CertInfo = {
  name: "payments-api", namespace: "production", source: "cert-manager", daysRemaining: 0, isCA: false,
  status: "issue-failed", statusReason: "The certificate request has failed to complete and will be retried: 403 unauthorized",
  certificateName: "payments-api", secretName: "payments-api-tls", certManagerReady: false,
};
const issued: CertInfo = {
  name: "api-gateway-tls", namespace: "production", source: "cert-manager", daysRemaining: 90, isCA: false,
  notBefore: "2026-09-01T00:00:00Z", notAfter: "2027-01-01T00:00:00Z", status: "valid", certificateName: "api-gateway",
};

const ok = (certificates: CertInfo[], skippedNamespaces?: string[]) => ({
  data: { certificates, summary: { total: certificates.length, valid: 1, expiringSoon: 0, expired: 0, parseErrors: 0 }, skippedNamespaces },
  isLoading: false, isError: false, error: null, refetch: vi.fn(),
});

const renderPage = () => render(<MemoryRouter><CertificateDashboardPage /></MemoryRouter>);

describe("CertificateDashboardPage", () => {
  beforeEach(() => {
    useCertificates.mockClear();
    useAppStore.setState({ currentNamespace: "all", currentContext: "c", allowedNamespacesByContext: {} });
  });

  it("labels a Certificate that isn't issued yet with the reason from its conditions", () => {
    query.current = ok([pending, issued]);
    renderPage();
    const table = within(screen.getByRole("table"));
    expect(table.getByText("Issuing failed")).toBeInTheDocument();
    expect(table.getByText(/failed to complete and will be retried/)).toBeInTheDocument();
    expect(table.queryByText("Parse error")).not.toBeInTheDocument();
    // The Secret's row says which Certificate manages it.
    expect(table.getByText("Certificate api-gateway")).toBeInTheDocument();
    // The counts under the table use the labels, not the status ids.
    expect(screen.getByTestId("status-counts")).toHaveTextContent("Issuing failed, Valid");
  });

  it("says a Certificate's readiness and key size in words", () => {
    query.current = ok([{ ...issued, certManagerReady: true, keySize: 2048, keyAlgorithm: "RSA" }]);
    table.expanded = true;
    renderPage();
    table.expanded = false;
    const details = within(screen.getByRole("region", { name: "expanded 0" }));
    expect(details.getByText("Ready").nextElementSibling).toHaveTextContent(/^Yes$/);
    expect(details.getByText("2048 bits")).toBeInTheDocument();
    expect(details.queryByText(/True/)).toBeNull();
  });

  it("links each certificate to the Secret that holds it", () => {
    query.current = ok([pending, issued]);
    renderPage();
    const table = within(screen.getByRole("table"));
    // A Secret read and merged with its Certificate: the row is the Secret.
    expect(table.getByRole("link", { name: "production/api-gateway-tls" })).toHaveAttribute("href", "/resources/secrets/production/api-gateway-tls");
    // A Certificate whose Secret wasn't read: the row is the Certificate, its Secret the one it writes.
    expect(table.getByText("production/payments-api").closest("a")).toBeNull();
  });

  it("counts the certificates not issued yet in the summary cards, so they add up to the total", () => {
    const issuing: CertInfo = { ...pending, name: "shop", status: "issuing", statusReason: "Issuing certificate as Secret does not exist" };
    query.current = {
      ...ok([pending, issuing, issued]),
      data: { certificates: [pending, issuing, issued], summary: { total: 3, valid: 1, expiringSoon: 0, expired: 0, parseErrors: 0, issueFailed: 1, issuing: 1, pending: 0 } },
    };
    renderPage();
    const card = screen.getByText("1 failed · 1 issuing").parentElement!;
    expect(card).toHaveTextContent("2Not issued1 failed · 1 issuing");
  });

  // Six cards took four columns and wrapped 4 + 2 at 1024 px; laid out as
  // Vulnerabilities' and Policies' cards are, they take one row where they
  // fit and two even rows where they don't.
  it("lays out its cards in even rows, as the other summary pages do", () => {
    query.current = {
      ...ok([pending, issued]),
      data: { certificates: [pending, issued], summary: { total: 6, valid: 1, expiringSoon: 1, expired: 1, parseErrors: 1, notYetValid: 1, issueFailed: 1, issuing: 0, pending: 0 } },
    };
    renderPage();
    const cards = document.querySelectorAll(".kg-card");
    expect(cards).toHaveLength(7);
    expect(cards[0]!.parentElement).toHaveClass("grid-cols-2", "@min-[39rem]:grid-cols-4", "@min-[69rem]:grid-cols-7");
  });

  it("shows no access instead of an empty list when Secrets can't be listed", () => {
    query.current = {
      data: undefined, isLoading: false, isError: true, refetch: vi.fn(),
      error: new ApiError(403, "Forbidden", { error: "forbidden", message: "You can't list Secrets in any namespace this covers" }),
    };
    renderPage();
    expect(screen.getByRole("heading", { name: "Couldn't load the certificates" })).toBeInTheDocument();
    expect(screen.getByText(/isn't allowed to read this/)).toBeInTheDocument();
    expect(screen.queryByText("No certificates found")).not.toBeInTheDocument();
  });

  it("reads the picked namespace, or the allowed ones", () => {
    query.current = ok([], ["vault"]);
    useAppStore.setState({ currentNamespace: "production" });
    const { unmount } = renderPage();
    expect((useCertificates.mock.lastCall?.[0] as CertFilters).namespace).toBe("production");
    expect(screen.getByText("You can't list Secrets in vault, so its certificates aren't included.")).toBeInTheDocument();
    unmount();

    useAppStore.setState({ currentNamespace: "all", allowedNamespacesByContext: { c: ["a", "b"] } });
    renderPage();
    expect((useCertificates.mock.lastCall?.[0] as CertFilters).namespaces).toEqual(["a", "b"]);
  });

  it("names the namespace picked when it has none, and offers All namespaces", () => {
    useAppStore.setState({ currentNamespace: "kube-public" });
    query.current = ok([]);
    renderPage();
    expect(screen.getByText("There are no certificates in kube-public")).toBeInTheDocument();
    expect(screen.queryByText(/This cluster has no TLS Secrets/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "All namespaces" }));
    expect(useAppStore.getState().currentNamespace).toBe("all");
  });

  // The counts are of the certificates with the status picked, and say so.
  it("says the counts are of the status picked", () => {
    query.current = ok([issued]);
    render(<MemoryRouter initialEntries={["/security?tab=certificates&status=valid"]}><CertificateDashboardPage /></MemoryRouter>);
    expect(screen.getByText("The counts are of the certificates with the status picked.")).toBeInTheDocument();
  });

  // The button goes with the empty state: focus moves to the filter, not the page.
  it("offers All statuses when none has the status picked, and leaves focus on the filter", () => {
    query.current = ok([]);
    function Address() { return <p data-testid="address">{useLocation().search}</p>; }
    render(<MemoryRouter initialEntries={["/security?tab=certificates&status=expired"]}><CertificateDashboardPage /><Address /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "All statuses" }));
    expect(screen.getByTestId("address")).toHaveTextContent(/^\?tab=certificates$/);
    expect(screen.getByRole("combobox", { name: "Filter by status" })).toHaveFocus();
  });

  it("says nothing about what the counts are of with no status picked", () => {
    query.current = ok([issued]);
    renderPage();
    expect(screen.queryByText(/The counts are of/)).not.toBeInTheDocument();
  });

  // A user who may not read Secrets gets cert-manager's Certificates, with
  // the dates from their status, and the page says what that leaves out.
  it("says when the list is cert-manager's Certificates only", () => {
    query.current = { ...ok([issued]), data: { ...ok([issued]).data, secretsRefused: true, certManager: "ok" } };
    const { unmount } = renderPage();
    expect(screen.getByText(/You may not list Secrets, so this lists cert-manager's Certificates only/)).toBeInTheDocument();
    expect(within(screen.getByRole("table")).getByTitle("api-gateway-tls")).toBeInTheDocument();
    unmount();

    query.current = { ...ok([]), data: { ...ok([]).data, secretsRefused: true, certManager: "ok" } };
    renderPage();
    expect(screen.queryByText(/This cluster has no TLS Secrets/)).not.toBeInTheDocument();
    expect(screen.getByText("No cert-manager Certificates")).toBeInTheDocument();
  });

  it("says a namespace whose Secrets it couldn't read has its cert-manager Certificates only", () => {
    query.current = { ...ok([issued], ["vault"]), data: { ...ok([issued], ["vault"]).data, certManager: "ok" } };
    renderPage();
    expect(screen.getByText(/You can't list Secrets in vault: there, only cert-manager's Certificates are listed/)).toBeInTheDocument();
  });

  // Where cert-manager's Certificates were refused too, nothing of the
  // namespace was read: the page names it, and doesn't say its
  // Certificates are listed.
  describe("names the namespaces where it could read neither Secrets nor Certificates", () => {
    const answer = (certificates: CertInfo[], extra: Record<string, unknown>) => ({ ...ok(certificates), data: { ...ok(certificates).data, certManager: "ok", ...extra } });

    it("with Secrets read elsewhere", () => {
      query.current = answer([issued], { skippedNamespaces: ["vault", "billing"], certManagerSkippedNamespaces: ["vault"] });
      renderPage();
      expect(screen.getByText("You can't list Secrets or cert-manager's Certificates in vault, so its certificates aren't included.")).toBeInTheDocument();
      expect(screen.getByText(/You can't list Secrets in billing: there, only cert-manager's Certificates are listed/)).toBeInTheDocument();
      expect(screen.queryByText(/in vault: there, only cert-manager's Certificates are listed/)).not.toBeInTheDocument();
    });

    it("with Secrets refused everywhere", () => {
      query.current = answer([], { secretsRefused: true, certManagerSkippedNamespaces: ["vault"] });
      renderPage();
      expect(screen.getByText(/You may not list Secrets, so this lists cert-manager's Certificates only/)).toBeInTheDocument();
      expect(screen.getByText("You can't list Secrets or cert-manager's Certificates in vault, so its certificates aren't included.")).toBeInTheDocument();
      expect(screen.queryByText("No cert-manager Certificates")).not.toBeInTheDocument();
      expect(screen.getByText("No cert-manager Certificates in the namespaces KubeGlass could read")).toBeInTheDocument();
    });

    it("says nothing was found only in what it read", () => {
      query.current = { ...ok([], ["vault"]), data: { ...ok([], ["vault"]).data, certManager: "notInstalled" } };
      renderPage();
      expect(screen.queryByText(/This cluster has no TLS Secrets/)).not.toBeInTheDocument();
      expect(screen.getByText("No certificates in the namespaces KubeGlass could read")).toBeInTheDocument();
    });
  });

  // What a phone shows of a certificate is its Remaining column: an expired
  // one says so in red, whatever its days, and one that expires within a
  // day says Today, a word on its own, as Expired is.
  it("says expired, in red, not 0d in amber, and Today for one that expires today", () => {
    const expired: CertInfo = { ...issued, name: "old-tls", status: "expired", daysRemaining: -1, notAfter: "2026-10-15T08:00:00Z" };
    const longGone: CertInfo = { ...issued, name: "gone-tls", status: "expired", daysRemaining: -13, notAfter: "2026-10-03T08:00:00Z" };
    const today: CertInfo = { ...issued, name: "today-tls", status: "expiring-soon", daysRemaining: 0, notAfter: "2026-10-16T08:00:00Z" };
    query.current = ok([expired, longGone, today]);
    renderPage();
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    expect(within(rows[0]!).getAllByText("Expired").some((el) => el.className.includes("text-status-error"))).toBe(true);
    expect(within(rows[0]!).queryByText("0d")).not.toBeInTheDocument();
    expect(within(rows[1]!).getByText("Expired 12 days ago")).toHaveClass("text-status-error");
    expect(within(rows[2]!).getByText("Today")).toBeInTheDocument();
    // An expired certificate's bar is empty: it goes, and leaves the 9rem
    // column to the words, which were cut at 1024 px ("Expired 12 days ag").
    expect(rows[1]!.querySelector("[data-expiry-bar]")).toBeNull();
    expect(within(rows[1]!).getByText("Expired 12 days ago")).not.toHaveClass("whitespace-nowrap");
    expect(rows[2]!.querySelector("[data-expiry-bar]")).not.toBeNull();
  });

  // At 1024 px the Status column is at its 7rem least, where the badge was
  // cut to "Expiring soo": its words wrap in it instead.
  it("lets a status badge's words wrap in a narrow Status column", () => {
    query.current = ok([{ ...issued, status: "expiring-soon", daysRemaining: 12 }]);
    renderPage();
    const row = within(screen.getByRole("table")).getAllByRole("row")[0]!;
    const words = within(row).getByText("Expiring soon");
    const cell = words.closest("td")!;
    for (const el of [words, words.parentElement!, cell]) expect(el).not.toHaveClass("whitespace-nowrap");
    expect(words.parentElement).toHaveClass("max-w-full");
  });

  // The status is the leaf's; an intermediate that expires first is named apart.
  it("names an intermediate in the chain that expires before the certificate", () => {
    query.current = ok([{ ...issued, chainExpiresFirst: { commonName: "Intermediate R3", notAfter: "2026-10-08T00:00:00Z", expired: true } }]);
    renderPage();
    expect(within(screen.getByRole("table")).getByText(/Its chain's Intermediate R3 expired on/)).toBeInTheDocument();
  });

  // A refresh that changes a row isn't read out, and an empty state is read once.
  it("reads out its empty state, not the table", () => {
    query.current = ok([issued]);
    const { unmount } = renderPage();
    expect(screen.getByRole("table").closest("[aria-live], [role=status]")).toBeNull();
    unmount();
    query.current = ok([]);
    renderPage();
    expect(screen.getByRole("status")).toBeInTheDocument();
    expectNoNestedLiveRegions();
  });
});

/** Each live region on the page sits in none: a region inside another can be read twice. */
function expectNoNestedLiveRegions() {
  for (const region of document.querySelectorAll("[aria-live], [role=status], [role=alert]")) {
    expect(region.parentElement?.closest("[aria-live], [role=status], [role=alert]") ?? null).toBeNull();
  }
}

