// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Where the focus goes when a trap turns off: back to what opened it. */
import { render, screen } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { useFocusTrap } from "../useFocusTrap";

// jsdom lays nothing out; the trap only counts controls with boxes.
const visible = () => [{}] as unknown as DOMRectList;
HTMLElement.prototype.getClientRects = visible;

afterEach(() => {
  document.body.innerHTML = "";
});

function outside(label: string) {
  const b = document.createElement("button");
  b.textContent = label;
  document.body.appendChild(b);
  return b;
}

/** A dialog whose field takes the focus as it mounts, as a Scale dialog's replica count does. */
function AutoFocusDialog({ open }: { open: boolean }) {
  const ref = useFocusTrap<HTMLDivElement>(open);
  if (!open) return null;
  return (
    <div ref={ref}>
      <button>Close</button>
      {/* eslint-disable-next-line jsx-a11y/no-autofocus -- what the test is about */}
      <input aria-label="Replicas" autoFocus />
    </div>
  );
}

/** Something inside that moves the focus out first, as a menu giving it back to its trigger does. */
function FocusElsewhere({ to }: { to: HTMLElement }) {
  useLayoutEffect(() => { to.focus(); }, [to]);
  return null;
}

function MenuDialog({ open, trigger }: { open: boolean; trigger: HTMLElement }) {
  const ref = useFocusTrap<HTMLDivElement>(open);
  if (!open) return null;
  return (
    <div ref={ref}>
      <FocusElsewhere to={trigger} />
      <button>Scale</button>
    </div>
  );
}

describe("useFocusTrap gives the focus back", () => {
  // It saved the focused element after autoFocus had moved it into the
  // dialog, so Esc on a Scale dialog left the focus on the page.
  it("to the button that opened it, though a field took the focus as it opened", () => {
    const opener = outside("Scale…");
    opener.focus();
    const { rerender } = render(<AutoFocusDialog open={false} />);
    rerender(<AutoFocusDialog open />);
    expect(screen.getByLabelText("Replicas")).toHaveFocus();
    rerender(<AutoFocusDialog open={false} />);
    expect(opener).toHaveFocus();
  });

  it("to what had the focus as it took it, when what opened it is gone", () => {
    const item = outside("Scale (a menu item)");
    const trigger = outside("More actions");
    item.focus();
    const { rerender } = render(<MenuDialog open={false} trigger={trigger} />);
    rerender(<MenuDialog open trigger={trigger} />);
    expect(screen.getByText("Scale")).toHaveFocus();
    item.remove();
    rerender(<MenuDialog open={false} trigger={trigger} />);
    expect(trigger).toHaveFocus();
  });

  it("opens on the dialog's own first control, past a close button marked to skip", () => {
    function Marked() {
      const ref = useFocusTrap<HTMLDivElement>(true);
      return (
        <div ref={ref}>
          <button data-skip-first-focus="">Close</button>
          <input aria-label="Name" />
        </div>
      );
    }
    render(<Marked />);
    expect(screen.getByLabelText("Name")).toHaveFocus();
  });
});
