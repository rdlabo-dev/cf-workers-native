import { useRef, useState } from "react";

export default function Attachments() {
  const [files, setFiles] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState("");
  const previewArea = useRef<HTMLDivElement>(null);
  const openFile = async (name: string) => {
    setError("");
    setPreview(name);
    const area = previewArea.current!;
    area.replaceChildren();
    const url = "/file/" + encodeURIComponent(name);
    if (name.endsWith(".png")) {
      const image = new Image();
      image.alt = name;
      image.src = url;
      await image.decode();
      area.replaceChildren(image);
      return;
    }
    const viewerURL = new URL("/assets/pdf.min.mjs", location.href).href;
    const pdfjs = await import(/* @vite-ignore */ viewerURL);
    pdfjs.GlobalWorkerOptions.workerSrc = "/assets/pdf.worker.min.mjs";
    const file = await fetch(url);
    if (!file.ok) throw Error("Cannot open file");
    const loading = pdfjs.getDocument({
      data: await file.arrayBuffer(),
      disableWorkerRendering: true,
      isEvalSupported: false,
    });
    try {
      const page = await (await loading.promise).getPage(1);
      const viewport = page.getViewport({ scale: 1 });
      const canvas = document.createElement("canvas");
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({ canvas, viewport }).promise;
      area.replaceChildren(canvas);
    } finally {
      await loading.destroy();
    }
  };
  const refresh = async () => {
    const response = await fetch("/files");
    if (!response.ok) throw Error(await response.text());
    setFiles(await response.json());
  };
  return (
    <section>
      <h2>Attachments</h2>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          try {
            const response = await fetch("/files", {
              method: "POST",
              body: new FormData(event.currentTarget),
            });
            if (!response.ok) throw Error(await response.text());
            await refresh();
          } catch (error) {
            setError(String(error));
          }
        }}
      >
        <input type="file" name="files" multiple required />
        <button>Save attachments</button>
      </form>
      <button
        id="refresh"
        onClick={() => refresh().catch((error) => setError(String(error)))}
      >
        Show saved files
      </button>
      <ul>
        {files.map((name) => (
          <li key={name}>
            <a
              href={"/file/" + name}
              onClick={(event) => {
                event.preventDefault();
                void openFile(name).catch((error) => setError(String(error)));
              }}
            >
              {name}
            </a>
            {name === "thumbnail.png" && (
              <img alt="Thumbnail" src={"/file/" + name} />
            )}
          </li>
        ))}
      </ul>
      {preview && <h3>{preview}</h3>}
      <div ref={previewArea} id="preview" />
      <p role="alert">{error}</p>
    </section>
  );
}
