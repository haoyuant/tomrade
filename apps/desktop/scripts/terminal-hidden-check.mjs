// A real TerminalCell nobody can see parses nothing (TOM-645): folded or scrolled away, or with its window hidden, it
// keeps its frames, and when it shows again its screen is the pane's current one at once. Too much output while it
// is hidden makes it attach again for a whole screen; a recording's snapshot while hidden is of the current screen;
// typing into it once it shows goes to the pane.
// Run: pnpm --filter @tomrade/desktop exec electron scripts/terminal-hidden-check.mjs
import { app, BrowserWindow } from "electron";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../../../packages/ui/package.json", import.meta.url));
const { build } = createRequire(require.resolve("vite"))("esbuild");
const bundle = await build({
  stdin: {
    contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import {Terminal} from '@xterm/xterm';
      import {TerminalCell} from './src/code-sessions/TerminalCell';
      // Every write xterm is handed, and the terminal it went to.
      window.writes = 0;
      const write = Terminal.prototype.write;
      Terminal.prototype.write = function (...args) { window.writes++; window.term = this; return write.apply(this, args); };
      createRoot(document.querySelector('.cell')).render(React.createElement(TerminalCell, {cell:'c0', sessionId:'s0', pane:'p0', tokens:{}, font:'', labels:{}, autoFocus:false}));`,
    resolveDir: fileURLToPath(new URL("../../../packages/ui/", import.meta.url)), loader: "tsx"
  },
  bundle: true, write: false, format: "iife", jsx: "automatic", loader: { ".css": "empty" },
  define: { "process.env.NODE_ENV": '"production"' }
});

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 700, height: 400, webPreferences: { backgroundThrottling: false } });
  const js = (code) => win.webContents.executeJavaScript(code);
  const wait = (ms = 200) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    await win.loadURL(`data:text/html,<html><body style='margin:0'><div class='cell' style='width:640px;height:320px;overflow:hidden'></div></body></html>`);
    await win.webContents.insertCSS(fs.readFileSync(require.resolve("@xterm/xterm/css/xterm.css"), "utf8"));
    await js(`window.sent = []; window.tomradeSurface = {send: m => sent.push(m), onMessage: fn => {window.receive = fn; return () => {}}}; void 0;`);
    // The page's visibility, as a minimized window would have it.
    await js(`window.shownPage = true; Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => shownPage ? 'visible' : 'hidden'}); void 0;`);
    await js(bundle.outputFiles[0].text + "\nvoid 0;");
    await wait();
    const attaches = () => js(`sent.filter(m => m.type === 'attach').length`);
    assert.equal(await attaches(), 1, "the cell attaches");

    let seq = 0;
    const frame = (text, full = false) => js(`receive({type:'frame', cell:'c0', seq:${++seq}, width:80, height:20, full:${full}, bytes:new TextEncoder().encode(${JSON.stringify(text)})}); void 0;`);
    const row = (y) => js(`term.buffer.active.getLine(${y}).translateToString(true)`);
    const writes = () => js("writes");
    /** A busy pane: each frame paints the top row anew, as a diff from the last. */
    const busy = async (n, from) => {
      for (let i = 0; i < n; i++) await frame(`\x1b[1;1H\x1b[2Kline ${from + i}`);
    };
    const fold = (folded) => js(`document.querySelector('.cell').style.display = ${folded ? "'none'" : "''"}; void 0;`);
    const minimize = (hidden) => js(`shownPage = ${!hidden}; document.dispatchEvent(new Event('visibilitychange')); void 0;`);

    await frame("\x1b[H\x1b[2Jfirst screen", true);
    await wait();
    assert.equal(await row(0), "first screen", "a cell on screen draws its frames");

    for (const [what, hide] of [["folded", fold], ["in a hidden window", minimize]]) {
      await hide(true);
      await wait();
      const before = await writes();
      await busy(300, 0);
      await wait();
      assert.equal(await writes(), before, `a cell ${what} hands xterm none of its frames`);
      assert.equal(await row(0), "first screen", `a cell ${what} keeps the screen it had`);
      await hide(false);
      await wait(50);
      assert.equal(await row(0), "line 299", `a cell ${what} shows the pane's current screen as it shows again`);
      assert.equal(await writes(), before + 1, `a cell ${what} draws what it missed in one write`);
      await frame("\x1b[H\x1b[2Jfirst screen", true);
      console.log("PASS", what);
    }

    // A recording asks for a keyframe while the cell is hidden: it is of the current screen.
    await fold(true);
    await wait();
    await busy(5, 1000);
    await js(`receive({type:'snapshot', cell:'c0', token:7}); void 0;`);
    await wait();
    const snapshot = await js(`(() => { const s = sent.find(m => m.type === 'snapshot' && m.token === 7); return s && {seq: s.seq, text: new TextDecoder().decode(s.bytes)}; })()`);
    assert.ok(snapshot?.text.includes("line 1004"), `a hidden cell's snapshot is of the current screen: ${JSON.stringify(snapshot)}`);
    assert.equal(snapshot.seq, seq, "the snapshot names the last frame it holds");
    await fold(false);
    console.log("PASS snapshot while hidden");

    // More output than it keeps: it attaches again as it shows, and the whole screen that comes is drawn.
    await fold(true);
    await wait();
    await busy(1, 2000);
    await frame("x".repeat(300 * 1024));
    await busy(3, 3000);
    const attached = await attaches();
    await fold(false);
    await wait();
    assert.equal(await attaches(), attached + 1, "a cell that missed too much attaches again as it shows");
    await busy(1, 4000);
    assert.notEqual(await row(0), "line 4000", "until the whole screen comes, a stale cell draws no diffs");
    await frame("\x1b[H\x1b[2Jwhole screen again", true);
    await wait(50);
    assert.equal(await row(0), "whole screen again", "the whole screen that comes is drawn");
    await busy(1, 5000);
    await wait(50);
    assert.equal(await row(0), "line 5000", "and the frames after it");
    assert.equal(await attaches(), attached + 1, "it attaches only once");
    console.log("PASS too much missed");

    // Typing into a cell that just showed goes to the pane.
    await fold(true);
    await wait();
    await busy(3, 6000);
    await fold(false);
    await js(`term.input('typed', true); void 0;`);
    await wait(50);
    assert.ok(await js(`sent.some(m => m.type === 'input' && m.data === 'typed')`), "typing into a just-shown cell reaches the pane");
    assert.equal(await row(0), "line 6002");
    console.log("PASS typing after showing");
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    win.destroy();
    app.exit(process.exitCode ?? 0);
  }
});
