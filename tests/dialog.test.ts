import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  rgbColor,
  stripTerminalSequences,
  TuiAltScreen,
  TuiMainScreen,
  visibleWidth,
  type OverlayHandle,
  type Terminal,
} from "@earendil-works/pi-tui";
import { AGENT_COLORS } from "../src/prefs/colors.ts";
import {
  DIALOG_OPTIONS,
  DialogEditor,
  DialogMenu,
  DialogSession,
  DialogTextView,
  PAGER_DIALOG_OPTIONS,
  dialogHeight,
  dialogInput,
  dialogTextView,
  frameDialog,
  withDialogSession,
} from "../src/ui/dialog.ts";
import { configureAgents } from "../src/ui/settings-ui.ts";
import { DEFAULT_MANAGER_SETTINGS, loadManagerSettings } from "../src/prefs/settings.ts";
import { createDialogDriver } from "./helpers/dialogDriver.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  colors: Object.fromEntries(AGENT_COLORS.map((color) => [color, rgbColor(238, 238, 238)])),
  style: (text: string) => text,
} as unknown as Theme;
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const host = (rows = 24) => ({ requestRender() {}, terminal: { rows } });
const DOWN = "\x1b[B";
const CTRL_S = "\x13";
const ESC = "\x1b";

function bounded(
  lines: readonly string[],
  width: number,
  rows: number,
  limit = dialogHeight(host(rows)),
) {
  assert.ok(lines.length <= limit, `${width}x${rows} too tall`);
  assert.ok(
    lines.every((line) => visibleWidth(line) <= width),
    `${width}x${rows} too wide`,
  );
}

// --- Primitives ---------------------------------------------------------------

test("frameDialog bounds, sanitizes, borders, and pads to a fixed height", () => {
  assert.equal(dialogHeight(host(24)), 21);
  for (const width of [0, 1, 3, 4, 20, 80]) {
    for (const height of [1, 4, 10]) {
      const lines = frameDialog(
        theme,
        width,
        height,
        "Agents 界\x1b]0;bad\x07",
        Array(30).fill("界".repeat(100)),
        "Esc close",
      );
      assert.ok(lines.length <= height);
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
      assert.ok(!lines.join("").includes("\x1b]0;bad"));
      if (width >= 4 && height >= 4) {
        const plain = lines.map(stripTerminalSequences);
        assert.match(plain[0]!, /^╭.*╮$/);
        assert.match(plain.at(-1)!, /^╰.*╯$/);
        assert.ok(plain.slice(1, -2).every((line) => /^│.*│$|^├.*┤$/.test(line)));
      }
    }
  }
  const short = frameDialog(theme, 80, 21, "Title", ["only"], "Esc");
  const tall = frameDialog(theme, 80, 21, "Title", Array(40).fill("row"), "Esc");
  assert.equal(short.length, 21);
  assert.equal(tall.length, 21);
});

test("menu restores selection, navigates, selects, saves, and cancels within bounds", () => {
  let selected: string | undefined;
  const rows = Array.from({ length: 30 }, (_, i) => ({
    id: String(i),
    label: `Field ${i}`,
    value: `Value 界 ${i}`,
    help: "Help",
  }));
  const menu = new DialogMenu(
    host(12),
    theme,
    "Settings",
    rows,
    (id) => {
      selected = id;
    },
    "20",
    "Enter edit · Esc close",
    "save",
  );
  assert.equal(menu.getSelectedId(), "20");
  const text = menu.render(80).join("\n");
  assert.ok(text.includes("Field 20"), "initial selection is scrolled into view");
  assert.ok(text.includes("Esc close"));
  menu.handleInput(DOWN);
  assert.equal(menu.getSelectedId(), "21");
  menu.handleInput("\r");
  assert.equal(selected, "21");
  menu.handleInput(CTRL_S);
  assert.equal(selected, "save");
  menu.handleInput(ESC);
  assert.equal(selected, undefined);
  for (const width of [1, 10, 40, 100]) bounded(menu.render(width), width, 12);
});

test("menu values keep their warning color and column even on the selected row", () => {
  const coloredTheme = {
    fg: (color: string, text: string) => {
      if (color === "warning") return `\x1b[33m${text}\x1b[0m`;
      if (color === "accent") return `\x1b[36m${text}\x1b[0m`;
      return text;
    },
  } as Theme;
  const menu = new DialogMenu(
    host(),
    coloredTheme,
    "Settings",
    [
      { id: "other", label: "Other", value: "42" },
      { id: "save", label: "Save and apply", value: "(changes)", valueColor: "warning" },
    ],
    () => {},
  );
  for (const selected of [false, true]) {
    if (selected) menu.handleInput(DOWN);
    const rendered = menu.render(80).join("\n");
    assert.match(rendered, /\x1b\[33m\(changes\)\x1b\[0m/);
    const plain = stripTerminalSequences(rendered);
    assert.match(plain, /Save and apply\s+│ \(changes\)/);
    const lines = plain.split("\n");
    assert.equal(
      lines.find((line) => line.includes("(changes)"))!.indexOf("(changes)"),
      lines.find((line) => line.includes("42"))!.indexOf("42"),
    );
    for (const width of [1, 10, 40, 100]) bounded(menu.render(width), width, 24);
  }
});

test("menu indicators occupy fixed middle slots without shifting labels or values", () => {
  const coloredTheme = {
    fg: (color: string, text: string) => {
      const code = color === "warning" ? 33 : color === "accent" ? 36 : undefined;
      return code ? `\x1b[${code}m${text}\x1b[0m` : text;
    },
  } as Theme;
  const indicators = ["● ●", "●  ", "  ●", "   ", "   "];
  const menu = new DialogMenu(
    host(),
    coloredTheme,
    "Settings",
    [
      {
        id: "both",
        label: "Maximum levels",
        value: "1",
        renderIndicators: (theme) => theme.fg("accent", "●") + " " + theme.fg("warning", "●"),
      },
      {
        id: "global",
        label: "[lab] Nerd Font icons",
        value: "2",
        renderIndicators: (theme) => theme.fg("accent", "●") + "  ",
      },
      {
        id: "project",
        label: "Concurrent agents",
        value: "3",
        renderIndicators: (theme) => "  " + theme.fg("warning", "●"),
      },
      { id: "default", label: "Status Widget", value: "4", renderIndicators: () => "   " },
      { id: "save", label: "Save and apply", value: "5", valueColor: "warning" },
    ],
    () => {},
  );
  for (let selected = 0; selected < indicators.length; selected++) {
    for (const width of [20, 40, 80]) {
      const lines = menu.render(width);
      bounded(lines, width, 24);
      const fields = lines.slice(2, 7).map(stripTerminalSequences);
      for (const [index, line] of fields.entries()) {
        const columns = line.split("│");
        assert.equal(columns[2], ` ${indicators[index]} `);
        assert.equal(columns[1]!.includes("●"), false, "dots never prefix the name");
        assert.equal(columns[3]!.trim(), String(index + 1));
        assert.equal(line.indexOf("│", 1), fields[0]!.indexOf("│", 1));
        assert.equal(
          line.lastIndexOf("│", line.length - 2),
          fields[0]!.lastIndexOf("│", fields[0]!.length - 2),
        );
      }
      assert.match(lines[2]!, /\x1b\[36m●\x1b\[0m \x1b\[33m●\x1b\[0m/);
      assert.match(lines[4]!, /\x1b\[33m●\x1b\[0m/);
      if (width === 80) assert.match(fields[1]!, /\[lab\] Nerd Font icons/);
    }
    menu.handleInput(DOWN);
  }
});

test("menu wraps long help text and reserves space for it", () => {
  const help =
    "Global saves your defaults for every project. Trusted project settings override these defaults in this project. Switching scope only changes where you save, not the values shown.";
  const rows = Array.from({ length: 20 }, (_, index) => ({
    id: String(index),
    label: `Field ${index}`,
    help,
  }));
  const menu = new DialogMenu(host(), theme, "Settings", rows, () => {}, "19");
  const lines = menu.render(60);
  bounded(lines, 60, 24);
  assert.ok(lines.some((line) => line.includes("Field 19")));
  const text = lines
    .slice(0, -3)
    .map(stripTerminalSequences)
    .map((line) => line.slice(1, -1).trim())
    .join(" ");
  assert.ok(text.includes(help), "the full help survives wrapping and framing");
  for (const height of [6, 12, 24]) {
    const shortMenu = new DialogMenu(host(height), theme, "Settings", rows, () => {}, "19");
    for (const width of [1, 10, 40, 100]) bounded(shortMenu.render(width), width, height);
  }
});

test("menu and input help preserve explicit newlines while sanitizing and wrapping", async () => {
  const help = "First option\nSecond option\r\nThird\x00 option\n" + "Long explanation ".repeat(8);
  const menu = new DialogMenu(
    host(),
    theme,
    "Settings",
    [{ id: "field", label: "Field", help }],
    () => {},
  );
  const check = (lines: readonly string[]) => {
    bounded(lines, 60, 24);
    const plain = lines.map(stripTerminalSequences).map((line) => line.slice(1, -1).trim());
    for (const text of ["First option", "Second option", "Third  option"])
      assert.ok(plain.includes(text), `${text} has its own line`);
    assert.ok(lines.every((line) => !/[\n\r\x00]/.test(line)));
    assert.ok(plain.filter((line) => line.includes("Long explanation")).length > 1);
  };
  check(menu.render(60));
  const ctx = {
    ui: {
      custom: (factory: Function) => {
        const input = factory(host(), theme, {}, () => {});
        check(input.render(60));
        return Promise.resolve(undefined);
      },
    },
  } as unknown as ExtensionCommandContext;
  await dialogInput(ctx, "Field", "1", help);
});

test("multiline editor forwards focus, keeps cursor visible, applies with Ctrl+S, and cancels", () => {
  let applied: string | undefined;
  const editor = new DialogEditor(
    host(12),
    theme,
    "System prompt",
    Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n"),
    (value) => {
      applied = value;
    },
  );
  editor.focused = true;
  assert.equal(editor.getEditor().focused, true);
  editor.handleInput(DOWN);
  editor.handleInput("\r");
  assert.equal(applied, undefined, "Enter inserts a newline rather than submitting");
  editor.handleInput("\x1b[F");
  for (const width of [1, 3, 10, 40, 100]) {
    const lines = editor.render(width);
    bounded(lines, width, 12);
    if (width >= 40)
      assert.ok(
        lines.some((line) => line.includes(CURSOR_MARKER)),
        "cursor survives cropping",
      );
  }
  editor.handleInput(CTRL_S);
  assert.equal(applied, editor.getEditor().getText());
  editor.handleInput(ESC);
  assert.equal(applied, undefined);
});

test("multiline editor strips control sequences but returns unchanged prefill verbatim", () => {
  let value: string | undefined;
  const initial = "hello\tworld\r\n\x1b]0;injected\x07second\x00line";
  const editor = new DialogEditor(host(), theme, "Prompt", initial, (result) => {
    value = result;
  });
  assert.ok(!editor.getEditor().getText().includes("\x1b"));
  assert.ok(!editor.render(80).join("\n").includes("injected"));
  editor.handleInput(CTRL_S);
  assert.equal(value, initial);
});

// --- DialogTextView ---------------------------------------------------------
// A 24-row terminal yields a 24-row frame: two borders, 20 body rows, separator, footer.

const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const HOME = "\x1b[H";
const UP = "\x1b[A";
const END = "\x1b[F";
const CTRL_D = "\x04";
const CTRL_U = "\x15";
/** Frame = top border, body rows, separator, footer, bottom border. */
const frameBody = (lines: readonly string[]) => lines.slice(1, -3);
/** Body cells only, with border columns and styling removed. */
const body = (lines: readonly string[]) =>
  frameBody(lines).map((line) => stripTerminalSequences(line).slice(1, -1).trim());
const footerOf = (lines: readonly string[]) =>
  stripTerminalSequences(lines.at(-2) ?? "")
    .replace(/^│\s*/, "")
    .replace(/\s*│$/, "");

/** One numbered line per row, so scroll ranges read directly in the assertions. */
const numberedLines = (count: number) =>
  Array.from({ length: count }, (_, index) => `line ${index}`).join("\n");

/** Capture the pager view that dialogTextView mounts on a 24-row terminal. */
function pagerContext() {
  const views: DialogTextView[] = [];
  const options: unknown[] = [];
  const ctx = {
    ui: {
      custom: (factory: Function, opts: unknown) => {
        options.push(opts);
        views.push(factory(host(24), theme, {}, () => {}) as DialogTextView);
        return Promise.resolve(undefined);
      },
    },
  } as unknown as ExtensionCommandContext;
  return { views, options, ctx };
}

test("text view lays the whole text out from the top, not around a cursor", () => {
  const view = new DialogTextView(host(24), theme, "Output", numberedLines(60), false, () => {});
  const lines = view.render(80);
  // The pager fills the terminal, looser than the shared dialog bound.
  bounded(lines, 80, 24, 24);
  assert.equal(lines.length, 24);
  const shown = body(lines);
  assert.equal(shown[0], "line 0", "starts at the first line");
  assert.equal(shown[19], "line 19", "fills the 20-row body budget");
  assert.ok(!shown.includes("line 59"), "the tail is scrolled out, not the head");
  assert.match(footerOf(lines), /Lines 1-20\/60/);
});

test("text view omits the line range when the text fits the body", () => {
  const view = new DialogTextView(host(24), theme, "Task", "one\ntwo\nthree", false, () => {});
  const lines = view.render(80);
  bounded(lines, 80, 24, 24);
  assert.deepEqual(body(lines).slice(0, 3), ["one", "two", "three"]);
  assert.equal(footerOf(lines), "Esc close");
});

test("text view scrolls by line, page, and both ends", () => {
  let closed: unknown = "unset";
  const view = new DialogTextView(host(24), theme, "Output", numberedLines(100), false, (value) => {
    closed = value;
  });
  const range = () => footerOf(view.render(80));
  assert.match(range(), /Lines 1-20\/100/);
  view.handleInput(DOWN);
  assert.match(range(), /Lines 2-21\/100/);
  view.handleInput(PAGE_DOWN);
  assert.match(range(), /Lines 22-41\/100/);
  view.handleInput(PAGE_UP);
  assert.match(range(), /Lines 2-21\/100/);
  view.handleInput(END);
  assert.match(range(), /Lines 81-100\/100/);
  assert.equal(body(view.render(80)).at(-1), "line 99", "the last line is visible at the end");
  view.handleInput(HOME);
  assert.match(range(), /Lines 1-20\/100/);
  // Clamped at both ends instead of scrolling into blank space.
  view.handleInput(UP);
  assert.match(range(), /Lines 1-20\/100/);
  view.handleInput(END);
  view.handleInput(DOWN);
  assert.match(range(), /Lines 81-100\/100/);
  // Vim-style aliases: j/k step one line, Ctrl+U/Ctrl+D a full page.
  view.handleInput("k");
  assert.match(range(), /Lines 80-99\/100/);
  view.handleInput("j");
  assert.match(range(), /Lines 81-100\/100/);
  view.handleInput(CTRL_U);
  assert.match(range(), /Lines 61-80\/100/);
  view.handleInput(CTRL_D);
  assert.match(range(), /Lines 81-100\/100/);
  view.handleInput(ESC);
  assert.equal(closed, undefined, "Esc closes without a result");
});

test("text view keeps every line, sanitizes escapes, and re-wraps on width change", () => {
  const text = ["head \x1b[31mred\x00", "middle", "tail"].join("\r\n") + " " + "word ".repeat(40);
  const view = new DialogTextView(host(24), theme, "Output", text, false, () => {});
  const wideLines = view.render(120);
  bounded(wideLines, 120, 24, 24);
  const wide = body(wideLines);
  assert.ok(!wide.join("\n").includes("\x1b"), "escape stripped");
  assert.equal(wide[0], "head red", "control byte becomes a space");
  assert.ok(wide.includes("tail") || wide.some((line) => line.startsWith("tail ")));
  assert.ok(wide.join(" ").includes("word word word"), "long text wraps instead of clipping");
  // A narrower render re-lays-out the same text rather than reusing the wide slice.
  const narrowLines = view.render(40);
  bounded(narrowLines, 40, 24, 24);
  const narrow = body(narrowLines);
  assert.ok(narrow.length > 0);
  assert.equal(narrow[0], "head red");
  const wrapped = narrow.filter((line) => line.startsWith("word"));
  assert.ok(wrapped.length >= 4, `narrow width wraps the word run, saw ${wrapped.length}`);
});

test("text view keeps the end pinned when a resize re-wraps the layout", () => {
  const text = Array.from({ length: 30 }, (_, i) => `p${i} ${"w".repeat(60)}`).join("\n");
  const view = new DialogTextView(host(24), theme, "Output", text, false, () => {});
  const range = (lines: readonly string[]) =>
    footerOf(lines)
      .match(/Lines (\d+)-(\d+)\/(\d+)/)!
      .slice(1, 4) as [string, string, string];
  view.render(80);
  view.handleInput(END);
  assert.deepEqual(range(view.render(80)), ["11", "30", "30"], "pinned to the end at wide width");
  // A narrower terminal re-wraps every paragraph; a reader at the end stays at the new end.
  const narrow = view.render(20);
  bounded(narrow, 20, 24, 24);
  const [start, end, total] = range(narrow);
  assert.equal(end, total, "the last line is still visible after the re-wrap");
  assert.ok(
    Number(start) > 11,
    "the window moved with the re-wrap instead of keeping the old offset",
  );
  // Widening back re-pins to the end as well.
  assert.deepEqual(range(view.render(80)), ["11", "30", "30"]);
});

test("dialogTextView mounts the pager as a custom overlay", async () => {
  const { views, options, ctx } = pagerContext();
  await dialogTextView(ctx, "Output", numberedLines(40));
  const rendered = views[0]!.render(60);
  bounded(rendered, 60, 24, 24);
  assert.equal(body(rendered)[0], "line 0");
  assert.match(footerOf(rendered), /Lines 1-20\/40/);
  // The pager's frame fills the terminal, so the overlay must not re-clamp it.
  assert.deepEqual(options[0], PAGER_DIALOG_OPTIONS, "pager mounts with its own overlay options");
});

test("text view renders markdown with the shared theme and keeps scroll bounds", () => {
  initTheme();
  const text = [
    "# Head",
    "",
    "some **bold** body",
    "",
    "- one",
    "- two",
    "",
    ...Array.from({ length: 30 }, (_, i) => `line ${i}`),
    "probe \x1b]0;pwned\x07",
  ].join("\n");
  const view = new DialogTextView(host(24), theme, "Output", text, true, () => {});
  const lines = view.render(80);
  bounded(lines, 80, 24, 24);
  const shown = body(lines);
  assert.ok(shown.join("\n").includes("Head"), "the heading renders");
  assert.ok(shown.join("\n").includes("bold body"), "inline styling keeps its text");
  assert.ok(shown.join("\n").includes("one"), "list items render");
  // The themed renderer emits ANSI styling, which must survive into the frame.
  assert.ok(
    frameBody(lines).some((line) => line.includes("\x1b[")),
    "markdown styling is not stripped",
  );
  // Scroll bounds track the rendered rows, not the source lines.
  view.handleInput(END);
  const end = footerOf(view.render(80)).match(/Lines \d+-(\d+)\/(\d+)/)!;
  assert.equal(end[1], end[2], "End lands on the last rendered row");
  // Embedded escape bytes are sanitized before the renderer, not re-emitted.
  assert.ok(
    !view.render(80).join("\n").includes("pwned"),
    "the injected OSC payload does not survive into the frame",
  );
});

test("dialogTextView forwards the markdown flag to the pager", async () => {
  initTheme();
  const { views, ctx } = pagerContext();
  await dialogTextView(ctx, "Output", "# T", true);
  assert.equal(views[0]?.markdown, true, "markdown mode is passed through");
});

// --- DialogSession (driver) -------------------------------------------------

function sessionContext(onChild?: (component: any) => boolean) {
  const driver = createDialogDriver({ theme, timeoutMs: 3000 });
  if (onChild) driver.onChild = onChild;
  const ctx = {
    hasUI: true,
    mode: "tui",
    ui: { custom: driver.custom, notify() {} },
  } as unknown as ExtensionCommandContext;
  return { driver, ctx };
}

test("DialogSession delegates focus and ignores keys after a child finishes", async () => {
  const mounted: any[] = [];
  let notify = () => {};
  const { driver, ctx } = sessionContext((component) => {
    mounted.push(component);
    notify();
    return true;
  });
  const wait = (index: number) =>
    mounted[index]
      ? Promise.resolve(mounted[index])
      : new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`child ${index} not mounted`)), 2000);
          notify = () => {
            if (!mounted[index]) return;
            clearTimeout(timer);
            resolve(mounted[index]);
          };
        });

  const doneCalls: unknown[] = [];
  await withDialogSession(ctx, async (sessionCtx) => {
    const first = sessionCtx.ui.custom(
      (childHost, childTheme, _keys, done) =>
        new DialogEditor(childHost, childTheme, "Prompt", "hello", (value) => {
          doneCalls.push(value);
          done(value);
        }),
      DIALOG_OPTIONS,
    );
    const editor = (await wait(0)) as DialogEditor;
    const session = driver.session;
    assert.ok(session instanceof DialogSession);
    assert.equal(session.getComponent(), editor);
    session.focused = true;
    assert.equal(editor.focused, true);
    const rendered = session.render(80);
    assert.equal(rendered.length, dialogHeight(host()));
    assert.ok(rendered.some((line: string) => line.includes(CURSOR_MARKER)));
    editor.handleInput(ESC);
    assert.equal(await first, undefined);
    session.handleInput(CTRL_S);
    session.handleInput("x");
    assert.deepEqual(doneCalls, [undefined], "input after done is ignored until the next mount");

    const secondCalls: string[] = [];
    const second = sessionCtx.ui.custom(
      (_host, _theme, _keys, done) => ({
        handleInput(data: string) {
          secondCalls.push(data);
          if (data === "\r") done("second");
        },
        invalidate() {},
        render: () => ["next"],
      }),
      DIALOG_OPTIONS,
    );
    await wait(1);
    session.handleInput("\r");
    assert.deepEqual(secondCalls, ["\r"]);
    assert.equal(await second, "second");
  });
  assert.equal(driver.stats.outerOpens, 1);
  assert.equal(driver.stats.outerCompletions, 1);
  assert.equal(driver.stats.forcedRenders, 0);
});

test("DialogSession forwards mouse events to the active child until it finishes", async () => {
  const mounted: any[] = [];
  const { driver, ctx } = sessionContext((component) => {
    mounted.push(component);
    return true;
  });
  const seen: unknown[] = [];
  const event = {
    type: "wheel",
    button: "none",
    x: 1,
    y: 2,
    screenX: 3,
    screenY: 4,
    width: 10,
    height: 5,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: -2,
  } as const;
  await withDialogSession(ctx, async (sessionCtx) => {
    let finish = (_value: string) => {};
    const view = sessionCtx.ui.custom<string>((_host, _theme, _keys, done) => {
      finish = done;
      return {
        handleMouse(received: unknown) {
          seen.push(received);
          return { handled: true };
        },
        handleInput() {},
        invalidate() {},
        render: () => ["view"],
      };
    }, DIALOG_OPTIONS);
    while (!mounted.length) await new Promise((resolve) => setTimeout(resolve, 5));
    const session = driver.session as DialogSession;
    assert.deepEqual(session.handleMouse(event), { handled: true });
    assert.deepEqual(seen, [event]);
    finish("done");
    assert.equal(await view, "done");
    assert.equal(session.handleMouse(event), undefined, "finished views no longer get mouse input");
    assert.equal(seen.length, 1);
  });
});

test("withDialogSession shadows getter-only ui without mutating the original context", async () => {
  const { driver } = sessionContext(() => true);
  const notifications: string[] = [];
  const ui = { custom: driver.custom, notify: (message: string) => notifications.push(message) };
  let cwd = "/original";
  const ctx = Object.freeze({
    hasUI: true,
    mode: "tui",
    get ui() {
      return ui;
    },
    get cwd() {
      return cwd;
    },
  }) as unknown as ExtensionCommandContext;

  await withDialogSession(ctx, async (sessionCtx) => {
    assert.notEqual(sessionCtx.ui, ui);
    sessionCtx.ui.notify("scoped notification");
    assert.deepEqual(notifications, ["scoped notification"]);
    cwd = "/updated";
    assert.equal(sessionCtx.cwd, "/updated", "other context getters stay live");
    await withDialogSession(sessionCtx, async (nestedCtx) => {
      assert.equal(nestedCtx, sessionCtx, "nested sessions reuse the outer one");
      const result = await nestedCtx.ui.custom((_host, _theme, _keys, done) => {
        done("ok");
        return { invalidate() {}, render: () => ["child"] };
      }, DIALOG_OPTIONS);
      assert.equal(result, "ok");
    });
  });
  assert.equal(ctx.ui, ui);
  assert.equal(driver.stats.outerOpens, 1);
  assert.equal(driver.stats.outerCompletions, 1);
});

test("a failing child rejects without closing the session", async () => {
  const { driver, ctx } = sessionContext(() => true);
  let recovered = false;
  await withDialogSession(ctx, async (sessionCtx) => {
    await assert.rejects(
      () =>
        sessionCtx.ui.custom(() => {
          throw new Error("child");
        }, DIALOG_OPTIONS),
      /child/,
    );
    const result = await sessionCtx.ui.custom((_host, _theme, _keys, done) => {
      done("ok");
      return { invalidate() {}, render: () => ["recovered"] };
    }, DIALOG_OPTIONS);
    recovered = result === "ok";
  });
  assert.equal(recovered, true);
  assert.equal(driver.stats.outerOpens, 1);
  assert.equal(driver.stats.outerCompletions, 1);
});

// --- Real TUI renderers --------------------------------------------------------

class RecordingTerminal implements Terminal {
  columns = 100;
  rows = 24;
  kittyProtocolActive = false;
  writes: string[] = [];
  input: (data: string) => void = () => {};
  start(onInput: (data: string) => void): void {
    this.input = onInput;
  }
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.writes.push(data);
  }
  moveBy(lines: number): void {
    this.write(`\x1b[${Math.abs(lines)}${lines < 0 ? "A" : "B"}`);
  }
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {
    this.write("\x1b[2K");
  }
  clearFromCursor(): void {
    this.write("\x1b[J");
  }
  clearScreen(): void {
    this.write("\x1b[2J");
  }
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}
}

/** Mimics pi's ctx.ui.custom: overlays are shown on the TUI; others take focus until done. */
function tuiContext(
  tui: TuiMainScreen | TuiAltScreen,
  extra: Record<string, unknown> = {},
  onPassthroughDone?: () => void,
) {
  const stats = { opened: 0, closed: 0 };
  let overlay: OverlayHandle | undefined;
  const ctx = {
    hasUI: true,
    mode: "tui",
    ...extra,
    ui: {
      notify: () => {},
      ...(extra.ui as object),
      custom: (factory: Function, options: any) =>
        new Promise((resolve, reject) => {
          let finished = false;
          let component: any;
          if (options?.overlay) stats.opened++;
          const done = (value: unknown) => {
            if (finished) return;
            finished = true;
            if (options?.overlay) {
              stats.closed++;
              overlay?.hide();
              component?.dispose?.();
            } else onPassthroughDone?.();
            resolve(value);
          };
          Promise.resolve(factory(tui, theme, {}, done)).then((view) => {
            if (finished || !options?.overlay) return;
            component = view;
            overlay = tui.showOverlay(view, options.overlayOptions);
          }, reject);
        }),
    },
  } as unknown as ExtensionCommandContext;
  return { ctx, stats, overlay: () => overlay };
}

for (const Renderer of [TuiMainScreen, TuiAltScreen]) {
  test(`${Renderer.name}: settings transitions keep one overlay mounted without full redraws`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pi-dialog-renderer-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const terminal = new RecordingTerminal();
    terminal.rows = 12;
    const tui = new Renderer(terminal);
    t.after(() => tui.stop());
    tui.addChild({ invalidate() {}, render: () => ["Conversation behind the settings dialog"] });
    tui.start();
    const notifications: string[] = [];
    const { ctx, stats, overlay } = tuiContext(tui, {
      cwd: root,
      isProjectTrusted: () => true,
      ui: { notify: (message: string) => notifications.push(message) },
    });
    let applied = 0;
    const running = configureAgents(ctx, {
      agentDir: root,
      settings: { ...DEFAULT_MANAGER_SETTINGS },
      apply: () => applied++,
    });
    await settle();
    tui.renderNow();
    const bounds = overlay()?.getBounds();
    assert.ok(bounds);
    const redraws = tui.fullRedraws;
    terminal.writes = [];

    async function input(data: string): Promise<void> {
      terminal.input(data);
      // Render before Promise continuations mount the next view: completing a
      // field must not expose the conversation behind the dialog.
      assert.equal(tui.hasOverlay(), true);
      assert.equal(stats.closed, 0);
      tui.renderNow();
      assert.deepEqual(overlay()?.getBounds(), bounds);
      await settle();
      tui.renderNow();
      assert.equal(stats.opened, 1);
      assert.deepEqual(overlay()?.getBounds(), bounds);
      assert.equal(tui.fullRedraws, redraws);
      assert.ok(!terminal.writes.join("").includes("\x1b[2J"));
    }
    const replaceField = async (value: string) => {
      for (const key of ["\r", "\x05", "\x15", value, "\r"]) await input(key);
    };
    const selectRow = async (id: string) => {
      const session = tui.getFocusedComponent();
      assert.ok(session instanceof DialogSession);
      const menu = session.getComponent();
      assert.ok(menu instanceof DialogMenu);
      const target = menu.rows.findIndex((row) => row.id === id);
      for (let steps = 0; menu.getSelectedId() !== id && steps < 20; steps++) {
        const current = menu.rows.findIndex((row) => row.id === menu.getSelectedId());
        await input(current < target ? DOWN : "\x1b[A");
      }
      assert.equal(menu.getSelectedId(), id, `settings row ${id} is reachable`);
    };

    // Choose orchestration, then edit the numeric limits by their stable row ID.
    await input("\r");
    await input(DOWN);
    await input("\r");
    await selectRow("maxLevels");
    await replaceField("33");
    assert.ok(notifications.some((message) => message.includes("at most 32")));
    await replaceField("5");
    // The widget-mode chooser also reuses the overlay and preserves its bounds.
    await selectRow("widgetMode");
    await input("\r");
    await input(DOWN);
    await input("\r");
    await selectRow("maxLevels");
    // A canceled field editor and a scope toggle remain inside the same outer overlay.
    await input("\r");
    await input(ESC);
    await selectRow("scope");
    await input("\r");
    // Default Enter cancels the new scope confirmation without losing the draft.
    assert.equal(
      (tui.getFocusedComponent() as DialogSession).getComponent() instanceof DialogMenu,
      true,
    );
    assert.equal(
      ((tui.getFocusedComponent() as DialogSession).getComponent() as DialogMenu).getSelectedId(),
      "cancel",
    );
    await input("\r");
    terminal.input(CTRL_S);
    await running;
    assert.deepEqual(stats, { opened: 1, closed: 1 });
    assert.equal(tui.hasOverlay(), false);
    assert.equal(applied, 1);
    assert.equal(
      loadManagerSettings({ cwd: root, agentDir: root, includeProject: false }).settings.maxLevels,
      5,
    );
    assert.equal(
      loadManagerSettings({ cwd: root, agentDir: root, includeProject: false }).settings
        .subagentMode,
      "orchestration",
    );
    assert.equal(
      loadManagerSettings({ cwd: root, agentDir: root, includeProject: false }).settings.widgetMode,
      "minimal",
    );
  });

  test(`${Renderer.name}: a non-overlay custom view restores session focus`, async (t) => {
    const terminal = new RecordingTerminal();
    const tui = new Renderer(terminal);
    t.after(() => tui.stop());
    const background = { invalidate() {}, render: () => ["conversation"], focused: false };
    tui.addChild(background);
    tui.setFocus(background);
    tui.start();
    // Pi restores its normal editor after a non-overlay custom view.
    const { ctx, stats } = tuiContext(tui, {}, () => tui.setFocus(background));
    const view = (_h: unknown, _t: unknown, _k: unknown, done: (value?: unknown) => void) => ({
      invalidate() {},
      render: () => ["view"],
      handleInput: () => done(),
    });
    let passThroughCompleted = false;
    let outer: unknown;
    const running = withDialogSession(ctx, async (sessionCtx) => {
      await sessionCtx.ui.custom(view, DIALOG_OPTIONS);
      await sessionCtx.ui.custom((_host, _theme, _keys, done) => {
        done(undefined);
        return { invalidate() {}, render: () => [] };
      });
      passThroughCompleted = true;
      await sessionCtx.ui.custom(view, DIALOG_OPTIONS);
    });
    await settle();
    outer = tui.getFocusedComponent();
    assert.ok(outer instanceof DialogSession, "the outer session owns focus");
    terminal.input("\r");
    await settle();
    assert.equal(passThroughCompleted, true);
    assert.equal(stats.opened, 1);
    assert.equal(tui.getFocusedComponent(), outer);
    assert.equal((outer as { focused?: boolean }).focused, true);
    terminal.input("\r");
    await running;
    assert.equal(tui.hasOverlay(), false);
  });

  for (const throws of [false, true]) {
    test(`${Renderer.name}: immediately ${throws ? "throwing" : "finishing"} workflows leave no overlay`, async (t) => {
      const tui = new Renderer(new RecordingTerminal());
      t.after(() => tui.stop());
      tui.start();
      const { ctx, stats } = tuiContext(tui);
      const running = withDialogSession(ctx, () => {
        if (throws) throw new Error("immediate failure");
        return Promise.resolve();
      });
      if (throws) await assert.rejects(running, /immediate failure/);
      else await running;
      await settle();
      assert.equal(tui.hasOverlay(), false);
      assert.equal(stats.closed, stats.opened);
    });
  }
}

test("extension chooser menu supports Space, Enter, navigation and Escape", () => {
  const results: (string | undefined)[] = [];
  const menu = new DialogMenu(
    host(),
    theme,
    "Extensions",
    [
      { id: "a", label: "[ ] A" },
      { id: "b", label: "[x] B" },
    ],
    (id) => results.push(id),
    undefined,
    undefined,
    undefined,
    undefined,
    true,
  );
  menu.handleInput(" ");
  menu.handleInput("\x1b[32u");
  menu.handleInput("\x1b[32;65u");
  menu.handleInput(DOWN);
  menu.handleInput("\r");
  menu.handleInput(ESC);
  assert.deepEqual(results, ["a", "a", "a", "b", undefined]);
});
