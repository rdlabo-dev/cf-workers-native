// The WebView decoder applies embedded image orientation before transforms.
type Transform = {
  width?: number;
  height?: number;
  rotate?: number;
  fit?: "scale-down" | "cover" | "crop" | "contain" | "pad";
};
type Surface = ImageBitmap | OffscreenCanvas;
function render(source: Surface, options: Transform) {
  if (
    Object.keys(options).some(
      (k) => !["width", "height", "fit", "rotate"].includes(k),
    )
  )
    throw new Error("Unsupported offline image transform");
  for (const n of [options.width, options.height])
    if (n !== undefined && (!Number.isInteger(n) || n < 1 || n > 16384))
      throw new RangeError("Invalid image dimensions");
  const rotation = options.rotate ?? 0;
  if (![0, 90, 180, 270].includes(rotation))
    throw new RangeError("Unsupported image rotation");
  const swap = rotation === 90 || rotation === 270;
  const w = swap ? source.height : source.width,
    h = swap ? source.width : source.height;
  const width =
    options.width ?? Math.max(1, Math.round((w * (options.height ?? h)) / h));
  const height =
    options.height ?? Math.max(1, Math.round((h * (options.width ?? w)) / w));
  const fit = options.fit ?? "scale-down";
  if (!["scale-down", "cover", "crop", "contain", "pad"].includes(fit))
    throw new Error("Unsupported offline image fit");
  const cover = fit === "cover" || fit === "crop";
  const scale = Math.min(
    cover ? Math.max(width / w, height / h) : Math.min(width / w, height / h),
    fit === "scale-down" || fit === "crop" ? 1 : Infinity,
  );
  const dw = Math.max(1, Math.round(w * scale)),
    dh = Math.max(1, Math.round(h * scale));
  const cw = fit === "pad" ? width : Math.min(dw, width),
    ch = fit === "pad" ? height : Math.min(dh, height);
  if (cw * ch > 32 * 1024 * 1024)
    throw new RangeError("Offline image exceeds canvas pixel limit");
  const canvas = new OffscreenCanvas(cw, ch);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Image canvas unavailable");
  ctx.translate(cw / 2, ch / 2);
  ctx.rotate((rotation * Math.PI) / 180);
  const x = swap ? dh : dw,
    y = swap ? dw : dh;
  ctx.drawImage(source, -x / 2, -y / 2, x, y);
  return canvas;
}
export class LocalImages {
  async info(stream: ReadableStream<Uint8Array>) {
    const blob = await new Response(stream).blob();
    const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    const tag = String.fromCharCode(...bytes);
    const format = tag.startsWith("\x89PNG")
      ? "image/png"
      : bytes[0] === 255 && bytes[1] === 216
        ? "image/jpeg"
        : tag.startsWith("RIFF") && tag.endsWith("WEBP")
          ? "image/webp"
          : tag.startsWith("GIF8")
            ? "image/gif"
            : undefined;
    if (!format) throw new Error("Unsupported offline image format");
    const bitmap = await createImageBitmap(blob);
    try {
      return {
        format,
        width: bitmap.width,
        height: bitmap.height,
        fileSize: blob.size,
      };
    } finally {
      bitmap.close();
    }
  }
  input(stream: ReadableStream<Uint8Array>) {
    const transforms: Transform[] = [];
    const handle = {
      transform(options: Transform) {
        transforms.push({ ...options });
        return handle;
      },
      async output({ format, quality }: { format: string; quality?: number }) {
        if (!["image/jpeg", "image/png", "image/webp"].includes(format))
          throw new Error("Unsupported offline image output");
        if (
          quality !== undefined &&
          (!Number.isFinite(quality) || quality < 1 || quality > 100)
        )
          throw new RangeError("Invalid image quality");
        const bitmap = await createImageBitmap(
          await new Response(stream).blob(),
        );
        try {
          let canvas = render(bitmap, transforms[0] ?? {});
          for (const transform of transforms.slice(1))
            canvas = render(canvas, transform);
          const blob = await canvas.convertToBlob({
            type: format,
            quality: quality === undefined ? undefined : quality / 100,
          });
          if (blob.type !== format)
            throw new Error("Image encoder unavailable: " + format);
          return {
            contentType: () => blob.type,
            image: () => blob.stream(),
            response: (options?: { headers?: HeadersInit }) => {
              const headers = new Headers(options?.headers);
              headers.set("content-type", blob.type);
              return new Response(blob, { headers });
            },
          };
        } finally {
          bitmap.close();
        }
      },
    };
    return handle;
  }
}
