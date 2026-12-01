(async () => {
  const calls = [];
  async function request(url, options) {
    calls.push(String(url));
    try {
      return await fetch(url, options);
    } catch (error) {
      throw new Error(
        (options?.method ?? "GET") + " " + url + " failed: " + error,
      );
    }
  }
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK2QAAAAASUVORK5CYII=";
  const observed = () =>
    performance
      .getEntriesByType("resource")
      .map((entry) => new URL(entry.name, location.href))
      .filter(
        (url) =>
          /^(https?|wss?):$/.test(url.protocol) &&
          (url.protocol !== location.protocol || url.host !== location.host),
      )
      .map((url) => url.origin);
  const report = (stage, error) =>
    fetch("/__offline_report", {
      method: "POST",
      body: JSON.stringify({ stage, error, externalResources: observed() }),
    });
  const wait = async (operation) => {
    const deadline = Date.now() + 45000;
    do {
      const value = await operation();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 150));
    } while (Date.now() < deadline);
    throw Error(
      "Timed out waiting for " +
        operation +
        " | " +
        document.body.innerText.slice(-500),
    );
  };
  const fill = (node, value) => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set.call(node, value);
    node.dispatchEvent(new Event("input", { bubbles: true }));
  };
  try {
    let fileURL = localStorage.getItem("offline-proof-image");
    const title = "端末内のノート";
    const body = "端末だけで保存した本文 📝";
    if (!fileURL) {
      if (!localStorage.getItem("offline-proof-registered")) {
        await wait(
          () =>
            document.querySelectorAll('input[type="password"]').length === 2,
        );
        const inputs = document.querySelectorAll("form input");
        fill(inputs[0], "acceptance");
        fill(inputs[1], "Acceptance-password-29");
        fill(inputs[2], "Acceptance-password-29");
        document.querySelector('button[type="submit"]').click();
        (
          await wait(() =>
            [...document.querySelectorAll("nav.mobile-bottom-nav button")].find(
              (button) => button.textContent.trim() === "Me",
            ),
          )
        ).click();
        const logout = await wait(() =>
          [...document.querySelectorAll("button")].find((button) =>
            /^(log|sign) out$/i.test(button.textContent.trim()),
          ),
        );
        localStorage.setItem("offline-proof-registered", "1");
        logout.click();
        return; // Inkstone reloads its UI after clearing the old session.
      }
      await wait(
        () => document.querySelectorAll('input[type="password"]').length === 1,
      );
      const inputs = document.querySelectorAll("form input");
      fill(inputs[0], "acceptance");
      fill(inputs[1], "Acceptance-password-29");
      document.querySelector('button[type="submit"]').click();
      await wait(() => document.querySelector('button[aria-label="New note"]'));
      document.querySelector('button[aria-label="New note"]').click();
      const input = await wait(() =>
        document.querySelector('input[aria-label="Note title"]'),
      );
      fill(input, title);
      input.blur();
      const editor = await wait(() =>
        document.querySelector('.cm-content[contenteditable="true"]'),
      );
      editor.focus();
      const clipboard = new DataTransfer();
      clipboard.setData("text/plain", body + "\n\n");
      editor.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: clipboard,
        }),
      );
      const fileInput = await wait(() =>
        document.querySelector('input[type="file"][accept="image/*"]'),
      );
      const transfer = new DataTransfer();
      transfer.items.add(
        new File(
          [Uint8Array.from(atob(png), (c) => c.charCodeAt(0))],
          "offline.png",
          { type: "image/png" },
        ),
      );
      fileInput.files = transfer.files;
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      fileURL = await wait(async () => {
        const notes = (await (await request("/api/notes")).json()).notes;
        const note = notes.find((note) => note.title === title);
        if (!note) return;
        const stored = await (await request("/api/notes/" + note.id)).json();
        const match = stored.content?.match(/\/api\/files\/[a-z0-9]+/);
        if (match && stored.content.includes(body)) {
          localStorage.setItem("offline-proof-note", note.id);
          return match[0];
        }
      });
      localStorage.setItem("offline-proof-image", fileURL);
      await report("saved");
      return;
    }
    const id = localStorage.getItem("offline-proof-note");
    const saved = await request("/api/notes/" + id);
    const note = await saved.json();
    if (
      note.title !== title ||
      !note.content?.includes(fileURL) ||
      !note.content.includes(body)
    )
      throw Error(
        "Persisted note mismatch: " +
          JSON.stringify([saved.status, note.title, note.content, note.error]),
      );
    const option = await wait(
      () =>
        document.getElementById("note-option-" + id) ||
        document.querySelector('input[aria-label="Note title"]'),
    );
    if (option.id) option.click();
    const preview = await wait(() =>
      [...document.querySelectorAll("nav.mobile-bottom-nav button")].find(
        (button) => button.textContent.trim() === "View" && !button.disabled,
      ),
    );
    preview.click();
    await wait(() =>
      [...document.images].find(
        (img) =>
          img.alt === "offline" && img.complete && img.naturalWidth === 1,
      ),
    );
    const res = await request(fileURL);
    if (
      !res.ok ||
      btoa(String.fromCharCode(...new Uint8Array(await res.arrayBuffer()))) !==
        png
    )
      throw Error("Persisted image mismatch");
    const removed = await request(fileURL, {
      method: "DELETE",
      headers: { "X-Inkstone-Client": "1" },
    });
    if (!removed.ok || (await request(fileURL)).status !== 404)
      throw Error("Image deletion failed");
    await report("complete");
  } catch (error) {
    await report("failure", String(error) + " | " + calls.slice(-5).join(", "));
  }
})();
