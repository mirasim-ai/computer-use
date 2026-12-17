/**
 * Focus-only diffs must cancel on every platform's state spelling.
 *
 * Chromium writes the mark first (`focused, checked`). macOS writes it last, with no space
 * (`checked,focused`). Windows joins with spaces and may put `disabled` after it
 * (`checked focused disabled`). A click that only moves focus is not a change.
 */

import { stripFocus } from "../src/platform/driver-lines.ts";
import { substantiveElementSignature } from "../src/platform/driver-settle.ts";
import type { Element } from "../src/platform/types.ts";

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

const line = (state: string) => `e1: checkbox "Dark" ⟨row: Appearance⟩${state ? ` [${state}]` : ""}`;
const el = (state: string): Element =>
  ({ ref: "e1", role: "checkbox", name: "Dark", state, rect: { x: 0, y: 0, w: 10, h: 10 } });

check("a browser line that only gained focus matches the line without it",
  stripFocus(line("focused, checked")) === stripFocus(line("checked")));
check("…and a line that is only the focus mark loses the bracket",
  stripFocus(line("focused")) === line(""));
check("a Mac line that only gained focus matches the line without it",
  stripFocus(line("checked,focused")) === stripFocus(line("checked")),
  JSON.stringify(stripFocus(line("checked,focused"))));
check("…including when the value sits in front of the mark",
  stripFocus(line("filled:hello,focused")) === line("filled:hello"));
check("a Windows line that only gained focus matches the line without it",
  stripFocus(line("checked focused")) === stripFocus(line("checked")));
check("…and disabled, which Windows writes after the mark, stays",
  stripFocus(line("checked focused disabled")) === line("checked disabled")
  && stripFocus(line("focused disabled")) === line("disabled"));
check("a value that merely contains the word is not a focus mark",
  stripFocus(line("filled:the focused item")) === line("filled:the focused item"));
check("a real state change still differs once focus is ignored",
  stripFocus(line("unchecked,focused")) !== stripFocus(line("checked")));

check("the settle signature ignores a Mac focus mark",
  substantiveElementSignature([el("checked,focused")]) === substantiveElementSignature([el("checked")]));
check("…and a Windows one, including when disabled follows it",
  substantiveElementSignature([el("checked focused disabled")]) === substantiveElementSignature([el("checked disabled")]));
check("…and still tells a real toggle apart",
  substantiveElementSignature([el("checked,focused")]) !== substantiveElementSignature([el("unchecked")]));

console.log(failures ? `\n${failures} check(s) failed` : "\nall focus-line checks passed");
process.exit(failures ? 1 : 0);
