// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { isValidElement, type ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiModule from "@/lib/api";
import { ApiError } from "@/lib/api";
import { bytesToBase64, diffRows, rowsOf, valuesOf } from "@/lib/config-values";

import { ChangeList, ConfigValuesEditor } from "../ConfigValuesEditor";

const { put, confirm, success, saveBlob } = vi.hoisted(() => ({ put: vi.fn(), confirm: vi.fn(), success: vi.fn(), saveBlob: vi.fn() }));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, apiClient: { ...actual.apiClient, put } };
});
vi.mock("@/components/dialogs/ConfirmDialog", () => ({ confirm }));
vi.mock("@/lib/pod-download", () => ({ saveBlob }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { success, error: vi.fn(), apiError: vi.fn() } }));

const b64 = (s: string) => bytesToBase64(new TextEncoder().encode(s));

const secret = () => ({
  apiVersion: "v1",
  kind: "Secret",
  type: "Opaque",
  metadata: { name: "db-creds", namespace: "shop", resourceVersion: "7", labels: { "argocd.argoproj.io/instance": "shop" } },
  data: { username: b64("admin"), password: b64("hunter2"), "keystore.jks": bytesToBase64(new Uint8Array([0xfe, 0xed, 0x00])) },
});

/** Shows a masked Secret value and returns its text box. */
function shown(key: string): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: `Show the value of ${key}` }));
  return screen.getByRole("textbox", { name: `Value of ${key}` });
}

/** The object the editor sent with its last PUT. */
function sentObject(call = -1) {
  const [, body] = put.mock.calls.at(call)! as [string, { yaml: string }];
  return JSON.parse(body.yaml) as ReturnType<typeof secret>;
}

describe("ConfigValuesEditor", () => {
  beforeEach(() => {
    put.mockResolvedValue({ data: {} });
    confirm.mockResolvedValue(true);
  });

  it("masks a Secret's values until each is shown", () => {
    render(<ConfigValuesEditor kind="secret" object={secret()} onDone={vi.fn()} onReload={vi.fn()} />);
    expect(screen.queryByText("hunter2")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Value of password" })).toBeNull();
    const box = shown("password");
    expect(box).toHaveValue("hunter2");
    expect(box).toHaveFocus();
    expect(screen.queryByRole("textbox", { name: "Value of username" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Hide the value of password" }));
    expect(screen.queryByRole("textbox", { name: "Value of password" })).toBeNull();
  });

  it("shows each value decoded, and bytes that aren't text by their size", () => {
    render(<ConfigValuesEditor kind="secret" object={secret()} onDone={vi.fn()} onReload={vi.fn()} />);
    expect(shown("username")).toHaveValue("admin");
    expect(shown("password")).toHaveValue("hunter2");
    expect(screen.queryByRole("textbox", { name: "Value of keystore.jks" })).toBeNull();
    expect(screen.getByText("Binary, 3 B. Replace it from a file, or download it.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download the value of keystore.jks" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download the value of username" })).toBeNull();
  });

  it("applies a change, a rename, an added and a removed key through a dry run, then the YAML path", async () => {
    const onDone = vi.fn();
    render(<ConfigValuesEditor kind="secret" object={secret()} onDone={onDone} onReload={vi.fn()} />);
    fireEvent.change(shown("password"), { target: { value: "correct horse ✓" } });
    fireEvent.change(screen.getByDisplayValue("username"), { target: { value: "user" } });
    expect(screen.getByText("Renamed from username")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove keystore.jks" }));
    // The focus stays in the editor, on the way back.
    expect(screen.getByRole("button", { name: "Restore keystore.jks" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Add key" }));
    const newKey = screen.getAllByPlaceholderText("Key name").at(-1)!;
    expect(newKey).toHaveFocus();
    fireEvent.change(newKey, { target: { value: "api-key" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Value of api-key" }), { target: { value: "k-1" } });

    fireEvent.click(screen.getByRole("button", { name: /^Apply/ }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(true));

    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[0]![0]).toBe("/api/v1/namespaces/shop/secrets/db-creds/yaml?dryRun=true");
    expect(put.mock.calls[1]![0]).toBe("/api/v1/namespaces/shop/secrets/db-creds/yaml");
    const sent = sentObject();
    expect(sent.data).toEqual({ user: b64("admin"), password: b64("correct horse ✓"), "api-key": b64("k-1") });
    expect(sent).not.toHaveProperty("stringData");
    expect(sent.metadata.resourceVersion).toBe("7");
    expect(sentObject(0)).toEqual(sent);

    const asked = confirm.mock.calls[0]![0] as { title: string; guard: { objects: { metadata: unknown }[] }; variant: string; description: ReactElement };
    expect(asked.title).toBe("Apply changes to db-creds?");
    // GitOps and production notices come with the guard.
    expect(asked.guard.objects[0]!.metadata).toEqual(secret().metadata);
    expect(asked.variant).toBe("warning");
    expect(isValidElement(asked.description)).toBe(true);
    expect(success).toHaveBeenCalledWith("Saved the values of db-creds");
  });

  it("restores a removed key with its value", () => {
    render(<ConfigValuesEditor kind="secret" object={secret()} onDone={vi.fn()} onReload={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove password" }));
    expect(screen.queryByRole("textbox", { name: "Value of password" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restore password" }));
    expect(screen.getByDisplayValue("password")).toHaveFocus();
    expect(shown("password")).toHaveValue("hunter2");
  });

  it("stops at a dry run the API server refuses", async () => {
    put.mockRejectedValueOnce(new ApiError(422, "Unprocessable Entity", { error: "invalid", message: "Secret \"db-creds\" is invalid: data: Too long" }));
    const onDone = vi.fn();
    render(<ConfigValuesEditor kind="secret" object={secret()} onDone={onDone} onReload={vi.fn()} />);
    fireEvent.change(shown("password"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: /^Apply/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("data: Too long");
    expect(confirm).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledTimes(1);
    expect(onDone).not.toHaveBeenCalled();
  });

  // Only the values changed here go, with what the editor opened on as the
  // base, so a change to another key since doesn't stop the save.
  it("sends the object it opened on as the base", async () => {
    render(<ConfigValuesEditor kind="secret" object={secret()} onDone={vi.fn()} onReload={vi.fn()} />);
    fireEvent.change(shown("password"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: /^Apply/ }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    const [, body] = put.mock.calls[1]! as [string, { base: string }];
    expect(JSON.parse(body.base)).toEqual(secret());
  });

  it("names the keys that changed on the cluster too, and reloads what is saved now once asked", async () => {
    put.mockResolvedValueOnce({}).mockRejectedValueOnce(new ApiError(409, "Conflict", { error: "edit_conflict", message: "db-creds changed since you opened it: data.password", fields: ["data.password"], live: secret(), rebased: secret() }));
    const onReload = vi.fn(() => Promise.resolve());
    render(<ConfigValuesEditor kind="secret" object={secret()} onDone={vi.fn()} onReload={onReload} />);
    fireEvent.change(shown("password"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: /^Apply/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("db-creds changed on the cluster after you opened the editor: data.password. Nothing was saved. Reload to edit what is saved now.");
    confirm.mockReset();
    confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Load what is saved now?" })));
    expect(onReload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
  });

  it("has the focus on its first key as it opens, or on Add key without one", () => {
    const { unmount } = render(<ConfigValuesEditor kind="secret" object={secret()} onDone={vi.fn()} onReload={vi.fn()} />);
    expect(screen.getByDisplayValue("username")).toHaveFocus();
    unmount();
    render(<ConfigValuesEditor kind="secret" object={{ ...secret(), data: {} }} onDone={vi.fn()} onReload={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Add key" })).toHaveFocus();
  });

  it("downloads a binary value with the shared saveBlob", () => {
    render(<ConfigValuesEditor kind="secret" object={secret()} onDone={vi.fn()} onReload={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Download the value of keystore.jks" }));
    expect(saveBlob).toHaveBeenCalledWith(expect.any(Blob), "keystore.jks");
  });

  it("takes a Secret's old values out of kubectl's last-applied copy", async () => {
    const applied = `${JSON.stringify({ apiVersion: "v1", kind: "Secret", metadata: { name: "db-creds", namespace: "shop" }, data: { username: b64("admin"), password: b64("hunter2") } })  }\n`;
    const obj = { ...secret(), metadata: { ...secret().metadata, annotations: { "kubectl.kubernetes.io/last-applied-configuration": applied } } };
    const onDone = vi.fn();
    render(<ConfigValuesEditor kind="secret" object={obj} onDone={onDone} onReload={vi.fn()} />);
    fireEvent.change(shown("password"), { target: { value: "n3w-pass" } });
    fireEvent.click(screen.getByRole("button", { name: /^Apply/ }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(true));
    const sent = sentObject() as ReturnType<typeof secret> & { metadata: { annotations: Record<string, string> } };
    const annotation = sent.metadata.annotations["kubectl.kubernetes.io/last-applied-configuration"]!;
    expect(annotation).not.toContain(b64("hunter2"));
    expect(JSON.parse(annotation)).toMatchObject({ data: { username: b64("admin"), password: b64("n3w-pass") } });
    expect(annotation.endsWith("\n")).toBe(true);
  });

  it("won't apply keys Kubernetes refuses", () => {
    render(<ConfigValuesEditor kind="secret" object={secret()} onDone={vi.fn()} onReload={vi.fn()} />);
    const key = screen.getByDisplayValue("password");
    fireEvent.change(key, { target: { value: "user name" } });
    expect(key).toHaveAttribute("aria-invalid", "true");
    expect(key).toHaveAccessibleDescription('A key can have letters, digits, "-", "_" and "." only.');
    fireEvent.change(key, { target: { value: "username" } });
    expect(screen.getByText("Another key has this name.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Apply/ })).toBeDisabled();
  });

  it("applies with Cmd or Ctrl+Enter, and Esc asks before dropping changes", async () => {
    const onDone = vi.fn();
    render(<ConfigValuesEditor kind="secret" object={secret()} onDone={onDone} onReload={vi.fn()} />);
    const value = shown("password");

    // Nothing changed: Esc just leaves.
    fireEvent.keyDown(value, { key: "Escape" });
    expect(confirm).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenLastCalledWith(false);

    fireEvent.change(value, { target: { value: "new" } });
    confirm.mockResolvedValueOnce(false);
    fireEvent.keyDown(value, { key: "Escape" });
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Discard your changes to the values?" })));
    expect(onDone).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(value, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(onDone).toHaveBeenLastCalledWith(true));
    expect(sentObject().data.password).toBe(b64("new"));

    // Ctrl+S, as in the YAML tab, outside a Mac.
    put.mockClear();
    fireEvent.change(value, { target: { value: "newer" } });
    fireEvent.keyDown(value, { key: "s", ctrlKey: true });
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    expect(sentObject().data.password).toBe(b64("newer"));
  });

  // Its base64 is larger than the API's 1 MiB body limit; the YAML path takes
  // up to max_dynamic_body_size (5 MiB), and the value goes back untouched.
  it("saves a Secret near its 1 MiB size", async () => {
    const onDone = vi.fn();
    const big = "k".repeat(900_000);
    const obj = { ...secret(), data: { ...secret().data, "big.pem": b64(big) } };
    render(<ConfigValuesEditor kind="secret" object={obj} onDone={onDone} onReload={vi.fn()} />);
    fireEvent.change(shown("password"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: /^Apply/ }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(true));
    const [, body] = put.mock.calls.at(-1)! as [string, { yaml: string }];
    expect(body.yaml.length).toBeGreaterThan(1 << 20);
    expect((sentObject().data as Record<string, string>)["big.pem"]).toBe(b64(big));
  });

  it("edits a ConfigMap's text in data and leaves its binaryData as it is", async () => {
    const onDone = vi.fn();
    const cm = {
      apiVersion: "v1", kind: "ConfigMap", metadata: { name: "web", namespace: "shop" },
      data: { "nginx.conf": "worker_processes 1;\n" },
      binaryData: { "logo.png": bytesToBase64(new Uint8Array([0x89, 0x50])) },
    };
    render(<ConfigValuesEditor kind="configmap" object={cm} onDone={onDone} onReload={vi.fn()} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Value of nginx.conf" }), { target: { value: "worker_processes 2;\n" } });
    fireEvent.click(screen.getByRole("button", { name: /^Apply/ }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(true));
    const sent = JSON.parse((put.mock.calls.at(-1)![1] as { yaml: string }).yaml) as typeof cm;
    expect(sent.data).toEqual({ "nginx.conf": "worker_processes 2;\n" });
    expect(sent.binaryData).toEqual(cm.binaryData);
    expect(put.mock.calls[0]![0]).toBe("/api/v1/namespaces/shop/configmaps/web/yaml?dryRun=true");
  });
});

describe("ChangeList", () => {
  const initial = valuesOf("secret", { data: { password: b64("hunter2"), token: b64("abc") } });
  const rows = rowsOf(initial).map((r) => (r.key === "password" ? { ...r, value: { kind: "text" as const, text: "s3cret" } } : r)).filter((r) => r.key !== "token");

  it("masks a Secret's values until they are revealed", () => {
    render(<ChangeList changes={diffRows(initial, rows)} secret />);
    const list = screen.getByRole("list");
    expect(within(list).getByText("password")).toBeTruthy();
    expect(within(list).getByText("Changed")).toBeTruthy();
    expect(within(list).getByText("Removed")).toBeTruthy();
    expect(screen.getByText("This changes 2 keys:")).toBeTruthy();
    expect(screen.queryByText("s3cret")).toBeNull();
    expect(screen.queryByText("hunter2")).toBeNull();
    expect(within(list).getAllByRole("img", { name: "Hidden value" }).length).toBeGreaterThan(0);
    // The old and the new value are told apart in words, not only by a line through one.
    expect(within(list).getByText("to")).toHaveClass("sr-only");

    const reveal = screen.getByRole("button", { name: "Show values" });
    expect(reveal).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(reveal);
    expect(screen.getByText("s3cret")).toBeTruthy();
    expect(screen.getByText("hunter2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hide values" })).toHaveAttribute("aria-pressed", "true");
  });

  it("shows a ConfigMap's values as they are", () => {
    const cmInitial = valuesOf("configmap", { data: { a: "one" } });
    render(<ChangeList changes={diffRows(cmInitial, [{ id: 1, key: "a", original: "a", value: { kind: "text", text: "two" } }])} secret={false} />);
    expect(screen.getByText("two")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show values" })).toBeNull();
  });
});
