// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

// A textarea stands in for Monaco.
vi.mock("@/components/editor/lazyMonaco", () => ({
  MonacoEditor: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <textarea aria-label="editor" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
  DiffEditor: ({ original, modified, options }: { original: string; modified: string; options?: { readOnly?: boolean } }) => (
    <pre data-testid="diff" data-readonly={String(options?.readOnly)}>{`${original}|${modified}`}</pre>
  ),
}));

import { clearDraft, getDraft } from "../yamlDrafts";
import { YamlEditor } from "../YamlEditor";

describe("YamlEditor", () => {
  const editor = () => screen.getByLabelText<HTMLTextAreaElement>("editor");

  // The editor kept the first version forever: "# Loading..." if it opened
  // before the data, and stale text after every save.
  it("follows the server while there are no edits", () => {
    const { rerender } = render(<YamlEditor value="a: 1" />);
    rerender(<YamlEditor value="a: 2" />);
    expect(editor().value).toBe("a: 2");
  });

  it("says why it is read-only when there is a reason, and offers no Apply", () => {
    const { rerender } = render(<YamlEditor value="a: 1" readOnly readOnlyNote="This ConfigMap is immutable." onApply={() => true} />);
    expect(screen.getByText("This ConfigMap is immutable.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Apply/ })).toBeNull();
    // The note is about the editor being read-only.
    rerender(<YamlEditor value="a: 1" readOnlyNote="This ConfigMap is immutable." onApply={() => true} />);
    expect(screen.queryByText("This ConfigMap is immutable.")).toBeNull();
  });

  // Typing in the diff reached neither Apply nor the editor: Apply sent the text from before.
  it("shows the diff of the edits read-only, saying to close it to edit", () => {
    render(<YamlEditor value="replicas: 3" onApply={() => true} />);
    fireEvent.change(editor(), { target: { value: "replicas: 30" } });
    fireEvent.click(screen.getByRole("button", { name: "Show diff view" }));
    expect(screen.getByTestId("diff")).toHaveAttribute("data-readonly", "true");
    expect(screen.getByText("The diff is read-only. Close it to edit.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Hide diff view" }));
    expect(editor().value).toBe("replicas: 30");
    expect(screen.queryByText("The diff is read-only. Close it to edit.")).toBeNull();
  });

  it("keeps edits when the server changes, and drops them only when asked", () => {
    const { rerender } = render(<YamlEditor value="a: 1" />);
    fireEvent.change(editor(), { target: { value: "a: 1\nb: 1" } });
    rerender(<YamlEditor value="a: 2" />);
    expect(editor().value).toBe("a: 1\nb: 1");
    expect(screen.getByText("This object changed on the cluster after you started editing. Your edits are still here.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Discard my edits" }));
    expect(editor().value).toBe("a: 2");
  });

  // A rollout writes status every few seconds; that is no change to warn about.
  it("says nothing when only the status changed under the edits", () => {
    const { rerender } = render(<YamlEditor value={"spec:\n  replicas: 3\nstatus:\n  ready: 1\n"} />);
    fireEvent.change(editor(), { target: { value: "spec:\n  replicas: 4\nstatus:\n  ready: 1\n" } });
    rerender(<YamlEditor value={"metadata:\n  resourceVersion: \"9\"\nspec:\n  replicas: 3\nstatus:\n  ready: 2\n"} />);
    expect(screen.queryByText(/changed on the cluster/)).toBeNull();
    expect(editor().value).toContain("replicas: 4");
  });

  it("moves the edits onto the new version when asked", async () => {
    const onRebase = vi.fn(async () => ({ fields: [], live: "a: 2\n", rebased: "a: 2\nb: 1\n" }));
    const { rerender } = render(<YamlEditor value="a: 1" onApply={() => true} onRebase={onRebase} />);
    fireEvent.change(editor(), { target: { value: "a: 1\nb: 1" } });
    rerender(<YamlEditor value="a: 2\n" onApply={() => true} onRebase={onRebase} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Move my edits onto the new version" })); });
    expect(onRebase).toHaveBeenCalledWith("a: 1\nb: 1", "a: 1");
    expect(editor().value).toBe("a: 2\nb: 1\n");
    // The new version is what the edits start from now: no banner for it.
    expect(screen.queryByText(/changed on the cluster after you started editing/)).toBeNull();
    expect(screen.getByText("Your edits are on the cluster's new version. Apply them when you're ready.")).toBeInTheDocument();
  });

  it("names the fields both changed, and loads the new version with the other edits or saves over it", async () => {
    const conflict = { fields: ["spec.replicas"], live: "spec:\n  replicas: 4\n", rebased: "spec:\n  replicas: 4\n  paused: true\n" };
    const onApply = vi.fn(async (_v: string, _b: string, opts?: { overwrite?: boolean }) => (opts?.overwrite ? true : { conflict }));
    render(<YamlEditor value={"spec:\n  replicas: 3\n"} onApply={onApply} />);
    fireEvent.change(editor(), { target: { value: "spec:\n  replicas: 5\n  paused: true\n" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Apply YAML changes" })); });
    expect(onApply).toHaveBeenLastCalledWith("spec:\n  replicas: 5\n  paused: true\n", "spec:\n  replicas: 3\n", undefined);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("in a field your edit changes too, so nothing was saved");
    expect(alert).toHaveTextContent("spec.replicas");
    // The edits stay until the user picks.
    expect(editor().value).toContain("replicas: 5");

    fireEvent.click(screen.getByRole("button", { name: "Compare with the new version" }));
    expect(screen.getByTestId("diff").textContent).toBe("spec:\n  replicas: 4\n|spec:\n  replicas: 5\n  paused: true\n");
    fireEvent.click(screen.getByRole("button", { name: "Compare with the new version" }));

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save with my values" })); });
    expect(onApply).toHaveBeenLastCalledWith("spec:\n  replicas: 5\n  paused: true\n", "spec:\n  replicas: 3\n", { overwrite: true });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("loads the new version with the other edits", async () => {
    const conflict = { fields: ["spec.replicas"], live: "spec:\n  replicas: 4\n", rebased: "spec:\n  replicas: 4\n  paused: true\n" };
    render(<YamlEditor value={"spec:\n  replicas: 3\n"} onApply={() => ({ conflict })} />);
    fireEvent.change(editor(), { target: { value: "spec:\n  replicas: 5\n  paused: true\n" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Apply YAML changes" })); });
    fireEvent.click(screen.getByRole("button", { name: "Load the new version with my other edits" }));
    expect(editor().value).toBe(conflict.rebased);
    expect(screen.getByRole("status")).toHaveTextContent("except spec.replicas, which has the cluster's value");
  });

  it("says where the YAML stops parsing, without sending it", async () => {
    const onApply = vi.fn(() => true);
    const onDryRun = vi.fn(async () => ({}));
    render(<YamlEditor value="a: 1" onApply={onApply} onDryRun={onDryRun} />);
    fireEvent.change(editor(), { target: { value: "a: 1\nb: [1, 2" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Apply YAML changes" })); });
    expect(onApply).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/^Line 2, column \d+: /);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Validate/ })); });
    expect(onDryRun).not.toHaveBeenCalled();
  });

  it("shows Kubernetes' reason when the dry run fails", async () => {
    const reason = "Deployment in version \"v1\" cannot be handled as a Deployment: json: cannot unmarshal string into Go struct field DeploymentSpec.spec.replicas of type int32";
    render(<YamlEditor value="a: 1" onApply={() => true} onDryRun={async () => ({ error: "bad request for deployments \"web\"", reason })} />);
    fireEvent.change(editor(), { target: { value: "a: three" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Validate/ })); });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("bad request for deployments \"web\"");
    expect(alert).toHaveTextContent("spec.replicas of type int32");
  });

  it("shows what the server would store after a dry run, until the text changes again", async () => {
    const onDryRun = vi.fn(async () => ({ result: "a: 2\nb: default\n" }));
    render(<YamlEditor value="a: 1" onApply={() => true} onDryRun={onDryRun} />);
    fireEvent.change(editor(), { target: { value: "a: 2" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Validate/ })); });
    expect(onDryRun).toHaveBeenCalledWith("a: 2", "a: 1");

    fireEvent.click(screen.getByRole("button", { name: "What changes" }));
    expect(screen.getByTestId("diff").textContent).toBe("a: 1|a: 2\nb: default\n");

    // Another edit makes the result stale.
    fireEvent.click(screen.getByRole("button", { name: "What changes" }));
    fireEvent.change(editor(), { target: { value: "a: 3" } });
    expect(screen.queryByRole("button", { name: "What changes" })).toBeNull();
  });

  it("keeps edits not applied yet for the next time the editor opens, until they are discarded", () => {
    clearDraft("pod/x");
    const dirty = vi.fn();
    const { unmount } = render(<YamlEditor value="a: 1" onApply={() => true} draftKey="pod/x" onDirtyChange={dirty} />);
    fireEvent.change(editor(), { target: { value: "a: 9" } });
    expect(dirty).toHaveBeenLastCalledWith(true);
    unmount();
    // Closing the editor says there is nothing unsaved on screen any more.
    expect(dirty).toHaveBeenLastCalledWith(false);
    expect(getDraft("pod/x")).toEqual({ base: "a: 1", text: "a: 9" });

    render(<YamlEditor value="a: 1" onApply={() => true} draftKey="pod/x" />);
    expect(editor().value).toBe("a: 9");
    expect(screen.getByText("Unsaved edits, kept from the last time the editor was open")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(editor().value).toBe("a: 1");
    expect(getDraft("pod/x")).toBeUndefined();
  });

  it("drops the kept edits once they are applied", async () => {
    clearDraft("pod/y");
    render(<YamlEditor value="a: 1" onApply={() => true} draftKey="pod/y" />);
    fireEvent.change(editor(), { target: { value: "a: 2" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Apply YAML changes" })); });
    expect(getDraft("pod/y")).toBeUndefined();
  });
});
