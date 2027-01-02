"use strict";
/*
 * The game lies next to this page in locked pieces (see website/README.md). The password opens a small
 * box with the real key and the description of the file; everything is unlocked here, in the browser.
 * Finished pieces wait in the browser's private storage, so a broken connection or a closed tab only
 * costs the piece that was under way.
 */
{
  const GAME = "game/";
  const AT_ONCE = 3;
  const $ = id => document.getElementById(id);
  const wait = ms => new Promise(done => setTimeout(done, ms));
  const bytes = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
  const gb = n => n >= 1e9 ? (n / 1e9).toFixed(2) + " GB" : Math.round(n / 1e6) + " MB";

  class Stop extends Error {}          // a message meant for the reader

  /* Same rule as tools/website/lock_game.py: small letters, one dash between words. */
  const tidy = text => text.normalize("NFKC").toLowerCase().trim().replace(/[\s\-–—_.,]+/g, "-");

  async function readDoors() {
    const answer = await fetch(GAME + "access.json", { cache: "no-store" }).catch(() => null);
    if (!answer || !answer.ok) throw new Stop("The download can't be reached right now. Check your internet and try again.");
    return answer.json();
  }

  async function unlock(password) {
    const access = await readDoors();
    const raw = await crypto.subtle.importKey("raw", new TextEncoder().encode(tidy(password)), "PBKDF2", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: bytes(access.salt), iterations: access.rounds },
      raw, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
    for (const door of access.doors) {
      try {
        const open = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(door.iv) }, key, bytes(door.box));
        const game = JSON.parse(new TextDecoder().decode(open));
        game.key = await crypto.subtle.importKey("raw", bytes(game.key), "AES-GCM", false, ["decrypt"]);
        return game;
      } catch { /* not this door */ }
    }
    return null;
  }

  /* Where finished pieces wait: private storage on the disk, or memory where the browser has none. */
  async function openStore(game) {
    try {
      const disk = await navigator.storage.getDirectory();   // shared by every page of this address
      const root = await disk.getDirectoryHandle("root-light-download", { create: true });
      for await (const name of root.keys()) if (name !== game.folder) await root.removeEntry(name, { recursive: true });
      const folder = await root.getDirectoryHandle(game.folder, { create: true });
      const probe = await folder.getFileHandle("probe", { create: true });
      const pen = await probe.createWritable(); await pen.write("ok"); await pen.close();
      const kept = new Map();
      for await (const [name, handle] of folder.entries()) {
        const at = Number(name);
        if (Number.isInteger(at) && at < game.pieces) {
          const file = await handle.getFile();
          if (file.size === lengthOf(game, at)) kept.set(at, file);
        }
      }
      const room = await navigator.storage.estimate();
      let missing = 0;
      for (let at = 0; at < game.pieces; at++) if (!kept.has(at)) missing += lengthOf(game, at);
      if (room.quota - room.usage < missing * 1.05)
        throw new Stop("There is not enough free space for the download. Make about 3 GB free, use a normal window (not a private one) and try again.");
      return {
        kept,
        async put(at, data) {
          const handle = await folder.getFileHandle(String(at), { create: true });
          const pen = await handle.createWritable();      // appears under its name only when complete
          await pen.write(data); await pen.close();
          kept.set(at, await handle.getFile());
        },
      };
    } catch (error) {
      if (error instanceof Stop) throw error;
      const kept = new Map();
      return { kept, async put(at, data) { kept.set(at, new Blob([data])); } };
    }
  }

  const lengthOf = (game, at) => at < game.pieces - 1 ? game.piece : game.size - game.piece * (game.pieces - 1);

  function nonce(at) {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setUint32(8, at);
    return iv;
  }

  async function fetchPiece(game, at, onBytes) {
    const url = GAME + game.folder + "/" + String(at).padStart(3, "0") + ".bin";
    for (let attempt = 0; ; attempt++) {
      let got = 0;
      const giveUp = new AbortController();
      let alarm;
      const stillAlive = () => { clearTimeout(alarm); alarm = setTimeout(() => giveUp.abort(), 30000); };
      try {
        stillAlive();
        const answer = await fetch(url, { signal: giveUp.signal, cache: attempt ? "reload" : "default" });
        if (!answer.ok) throw new Error("answer " + answer.status);
        const parts = [], reader = answer.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          stillAlive(); parts.push(value); got += value.length; onBytes(value.length);
        }
        const locked = await new Blob(parts).arrayBuffer();
        return await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: nonce(at), additionalData: new TextEncoder().encode(game.folder + "/" + at + "/" + game.pieces) },
          game.key, locked);
      } catch (error) {
        onBytes(-got);
        if (attempt >= 7) throw new Stop("The connection keeps breaking. What you have so far is kept. Press Continue to go on.");
        $("detail").textContent = "The connection broke. Trying again by itself…";
        await wait(Math.min(20000, 1000 * 2 ** attempt));
      } finally { clearTimeout(alarm); }
    }
  }

  const keepOpen = event => { event.preventDefault(); event.returnValue = ""; };

  async function getGame(game) {
    const store = await openStore(game);
    const todo = [];
    let have = 0, before = 0, since = performance.now();
    for (let at = 0; at < game.pieces; at++) if (store.kept.has(at)) have += lengthOf(game, at); else todo.push(at);
    before = have;
    const show = () => {
      $("bar").value = have / game.size;
      const seconds = (performance.now() - since) / 1000, speed = (have - before) / seconds;
      const left = speed > 0 && seconds > 4 ? Math.ceil((game.size - have) / speed / 60) : 0;
      $("detail").textContent = gb(Math.min(have, game.size)) + " of " + gb(game.size)
        + (left ? ", about " + left + (left === 1 ? " minute" : " minutes") + " left" : "") + ". Please keep this page open.";
    };
    show();
    let shown = 0, failed = null;
    const count = n => { have += n; if (performance.now() - shown > 250) { shown = performance.now(); show(); } };
    const worker = async () => {
      while (todo.length && !failed) {
        const at = todo.shift();
        try { await store.put(at, await fetchPiece(game, at, count)); }
        catch (error) { failed = failed || error; }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
    if (failed) throw failed;
    $("bar").value = 1;
    return new Blob(Array.from({ length: game.pieces }, (_, at) => store.kept.get(at)), { type: "application/octet-stream" });
  }

  function save(game, file) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(file);
    link.download = game.name;
    document.body.append(link); link.click(); link.remove();
  }

  async function run(game) {
    $("ask").hidden = true; $("work").hidden = false; $("retry").hidden = true; $("save").hidden = true;
    $("stage").textContent = "Getting the game, version " + game.version;
    $("detail").classList.remove("bad");
    addEventListener("beforeunload", keepOpen);
    try {
      const file = await getGame(game);
      $("stage").textContent = "The game is ready";
      $("detail").textContent = "Your browser is saving " + game.name + " with your other downloads. Close this page only when it has finished.";
      $("save").hidden = false;
      $("save").onclick = () => save(game, file);
      save(game, file);
    } catch (error) {
      $("stage").textContent = "The download stopped";
      $("detail").classList.add("bad");
      $("detail").textContent = error instanceof Stop ? error.message
        : "Something went wrong while saving. Check that your disk has about 3 GB free, then press Continue.";
      $("retry").hidden = false;
      $("retry").onclick = () => run(game);
    } finally { removeEventListener("beforeunload", keepOpen); }
  }

  $("ask").addEventListener("submit", async event => {
    event.preventDefault();
    const say = (text, bad) => { $("message").textContent = text; $("message").classList.toggle("bad", !!bad); };
    if (!$("password").value.trim()) return say("Type the password first.", true);
    if (!globalThis.crypto?.subtle) return say("This browser is too old for the download. Please use a current Chrome, Edge or Firefox.", true);
    $("open").disabled = true;
    say("Checking the password…");
    try {
      const game = await unlock($("password").value);
      if (!game) say("That password doesn't fit. Check the words and try again.", true);
      else { $("password").value = ""; await run(game); }
    } catch (error) {
      say(error instanceof Stop ? error.message : "Something went wrong. Reload the page and try again.", true);
    } finally { $("open").disabled = false; }
  });

  /* The films play only while one can see them, and not for people who asked for less motion. */
  const films = document.querySelectorAll("video");
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) films.forEach(film => { film.controls = true; });
  else {
    const watch = new IntersectionObserver(all => all.forEach(one => one.isIntersecting ? one.target.play().catch(() => {}) : one.target.pause()), { threshold: 0.25 });
    films.forEach(film => watch.observe(film));
  }
}
