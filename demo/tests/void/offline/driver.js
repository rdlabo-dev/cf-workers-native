(async () => {
  const report = (stage, details = {}) =>
    fetch("/__offline_report", {
      method: "POST",
      body: JSON.stringify({ stage, ...details }),
    });
  const wait = async (fn) => {
    const end = Date.now() + 30000;
    while (Date.now() < end) {
      const value = await fn();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 120));
    }
    throw Error("Timeout " + fn + " " + document.body.innerText.slice(-600));
  };
  try {
    if (location.pathname === "/login") {
      if (localStorage.getItem("files-saved")) {
        location.href = "/";
        return;
      }
      const registered = localStorage.getItem("signup");
      await fetch("/__cookie/login", { method: "POST" });
      await fetch("/__cookie/a%20b/login", { method: "POST" });
      for (const path of ["/__cookie/account/", "/__cookie/a%20b/profile"]) {
        if ((await fetch(path)).status !== 204)
          throw Error("Missing scoped cookie on " + path);
      }
      const profile = await fetch("/api/profile");
      if (profile.status !== 401)
        throw Error("Expected protected profile, got " + profile.status);
      const form = document.querySelector("form");
      form.email.value = "offline@example.test";
      form.password.value = "Offline-example-123";
      if (!registered) localStorage.setItem("signup", "1");
      form.requestSubmit(
        form.querySelector(
          '[value="' + (registered ? "sign-in" : "sign-up") + '"]',
        ),
      );
      await wait(() => {
        const error = document.querySelector("[role=alert]")?.textContent;
        if (error) throw Error(error);
        return false;
      });
    } else if (location.pathname === "/") {
      const anonymous = await fetch("/api/profile", { credentials: "omit" });
      if (anonymous.status !== 401)
        throw Error("Anonymous profile returned " + anonymous.status);
      const profile = await (await fetch("/api/profile")).json();
      if (profile.email !== "offline@example.test")
        throw Error("Profile: " + JSON.stringify(profile));
      if (!localStorage.getItem("signed-out")) {
        const signout = await fetch("/api/auth/sign-out", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        if (!signout.ok)
          throw Error(
            "Logout " + signout.status + " " + (await signout.text()),
          );
        localStorage.setItem("signed-out", "1");
        location.href = "/login";
        return;
      }
      const input = await wait(() => {
        const input = document.querySelector("input:not([type=file])");
        return (
          input && Object.getOwnPropertyDescriptor(input, "value")?.set && input
        );
      });
      const message = "端末内の添付";
      if (!localStorage.getItem("files-saved")) {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        ).set.call(input, message);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 100));
        input.form.requestSubmit();
        await wait(() =>
          [...document.querySelectorAll("li strong")].some(
            (el) => el.textContent === message,
          ),
        );
        const canvas = document.createElement("canvas");
        canvas.width = 96;
        canvas.height = 48;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#248463";
        ctx.fillRect(0, 0, 96, 48);
        const photo = await new Promise((resolve) => canvas.toBlob(resolve));
        const encoder = new TextEncoder(),
          pdf = new Uint8Array(9 * 1024 * 1024);
        pdf.fill(32);
        const content = "0 .5 .3 rg 25 25 100 100 re f\n";
        const objects = [
          "<</Type /Catalog /Pages 2 0 R>>",
          "<</Type /Pages /Kids [3 0 R] /Count 1>>",
          "<</Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R>>",
          "<</Length " +
            content.length +
            ">>\nstream\n" +
            content +
            "endstream",
        ];
        let head = "%PDF-1.7\n";
        const offsets = [0];
        for (const [i, body] of objects.entries()) {
          offsets.push(head.length);
          head += i + 1 + " 0 obj\n" + body + "\nendobj\n";
        }
        pdf.set(encoder.encode(head));
        const xref = pdf.length - 256;
        const ending =
          "xref\n0 5\n0000000000 65535 f \n" +
          offsets
            .slice(1)
            .map((n) => String(n).padStart(10, "0") + " 00000 n \n")
            .join("") +
          "trailer\n<</Size 5 /Root 1 0 R>>\nstartxref\n" +
          xref +
          "\n";
        pdf.set(encoder.encode(ending), xref);
        pdf.set(encoder.encode("\n%%EOF"), pdf.length - 6);
        localStorage.setItem(
          "pdf-digest",
          Array.from(
            new Uint8Array(await crypto.subtle.digest("SHA-256", pdf)),
          ).join(","),
        );
        const files = new DataTransfer();
        files.items.add(new File([photo], "photo.png", { type: "image/png" }));
        files.items.add(
          new File([pdf], "document.pdf", { type: "application/pdf" }),
        );
        const field = document.querySelector("input[type=file]");
        field.files = files.files;
        field.form.requestSubmit();
        await wait(() =>
          document.querySelector("a[href='/file/document.pdf']"),
        );
        await wait(
          async () => (await (await fetch("/__job_started")).text()) === "1",
        );
        localStorage.setItem("files-saved", "1");
        await report("saved", { bytes: pdf.length });
      } else {
        await wait(async () => {
          document.querySelector("#refresh").click();
          const img = document.querySelector("img[alt=Thumbnail]");
          return img && img.naturalWidth === 16 && img.naturalHeight === 32;
        });
        if (!document.querySelector("li strong")?.textContent.includes(message))
          throw Error("Missing persisted message");
        const photo = new Image();
        photo.src = "/file/photo.png";
        await photo.decode();
        if (photo.naturalWidth !== 96 || photo.naturalHeight !== 48)
          throw Error("Original photo changed");
        const pdf = await fetch("/file/document.pdf", {
          headers: { range: "bytes=-5" },
        });
        if (
          pdf.status !== 206 ||
          (await pdf.text()) !== "%%EOF" ||
          pdf.headers.get("content-range") !== "bytes 9437179-9437183/9437184"
        )
          throw Error("Invalid PDF byte range");
        const all = await (await fetch("/file/document.pdf")).arrayBuffer();
        if (
          Array.from(
            new Uint8Array(await crypto.subtle.digest("SHA-256", all)),
          ).join(",") !== localStorage.getItem("pdf-digest")
        )
          throw Error("PDF digest changed");
        if (
          all.byteLength !== 9437184 ||
          new TextDecoder().decode(all.slice(0, 5)) !== "%PDF-"
        )
          throw Error("Invalid restored PDF");
        document.querySelector('a[href="/file/photo.png"]').click();
        await wait(
          () => document.querySelector("#preview img")?.naturalWidth === 96,
        );
        document.querySelector('a[href="/file/document.pdf"]').click();
        const canvas = await wait(() => {
          const text = document.querySelector("[role=alert]").textContent;
          if (text) throw Error(text);
          return document.querySelector("#preview canvas");
        });
        const pixel = [
          ...canvas.getContext("2d").getImageData(50, 150, 1, 1).data,
        ];
        if (
          canvas.width !== 200 ||
          pixel[1] < 100 ||
          pixel[1] > 145 ||
          pixel[0] > 10
        )
          throw Error("Wrong PDF drawing " + pixel);
        const deliveryAttempt = Number(
          await (await fetch("/__delivered_attempt")).text(),
        );
        if (deliveryAttempt < 2) throw Error("Expected resumed media job");
        const external = performance
          .getEntriesByType("resource")
          .map((e) => new URL(e.name))
          .filter(
            (u) => /^https?:$/.test(u.protocol) && u.host !== location.host,
          );
        if (external.length) throw Error("External assets: " + external);
        await report("complete", {
          email: profile.email,
          bytes: all.byteLength,
          thumbnail: [16, 32],
          deliveryAttempt,
          pdfPixel: pixel,
          externalResources: [],
        });
      }
    }
  } catch (error) {
    await report("failure", {
      error: String(error),
      path: location.pathname,
      text: document.body.innerText.slice(-700),
    });
  }
})();
