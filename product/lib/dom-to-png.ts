const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

type CaptureOptions = {
  scale?: number;
  background?: string;
};

function copyComputedStyle(
  source: CSSStyleDeclaration,
  target: CSSStyleDeclaration,
) {
  for (let index = 0; index < source.length; index++) {
    const property = source.item(index);
    target.setProperty(property, source.getPropertyValue(property));
  }
  target.animation = "none";
  target.transition = "none";
}

function cloneRenderedElement(element: HTMLElement) {
  const clone = element.cloneNode(true) as HTMLElement;
  const originals = [element, ...element.querySelectorAll("*")];
  const copies = [clone, ...clone.querySelectorAll("*")];
  const pseudoRules: string[] = [];

  originals.forEach((original, index) => {
    const copy = copies[index];
    if (!(copy instanceof HTMLElement || copy instanceof SVGElement)) return;
    copyComputedStyle(getComputedStyle(original), copy.style);

    if (original instanceof HTMLInputElement) {
      if (original.type !== "file") copy.setAttribute("value", original.value);
      copy.toggleAttribute("checked", original.checked);
    } else if (original instanceof HTMLTextAreaElement) {
      copy.textContent = original.value;
    } else if (original instanceof HTMLOptionElement) {
      copy.toggleAttribute("selected", original.selected);
    }

    for (const pseudo of ["::before", "::after", "::placeholder"]) {
      if (
        pseudo === "::placeholder" &&
        !(
          (original instanceof HTMLInputElement ||
            original instanceof HTMLTextAreaElement) &&
          original.placeholder &&
          !original.value
        )
      )
        continue;
      const style = getComputedStyle(original, pseudo);
      if (
        pseudo !== "::placeholder" &&
        (style.content === "none" || style.content === "normal")
      )
        continue;
      const rule = document.createElement("span").style;
      copyComputedStyle(style, rule);
      copy.setAttribute("data-png-node", String(index));
      pseudoRules.push(`[data-png-node="${index}"]${pseudo}{${rule.cssText}}`);
    }
  });

  return { clone, pseudoRules };
}

/** Rasterize the current element and its computed styles without fetching assets. */
export async function elementToPng(
  element: HTMLElement,
  { scale = 2, background }: CaptureOptions = {},
): Promise<Blob> {
  const { width, height } = element.getBoundingClientRect();
  if (!width || !height || !Number.isFinite(scale) || scale <= 0)
    throw new Error("Invalid screenshot dimensions");

  const { clone, pseudoRules } = cloneRenderedElement(element);
  Object.assign(clone.style, {
    boxSizing: "border-box",
    margin: "0",
    width: `${width}px`,
    height: `${height}px`,
  });

  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);

  const svg = document.createElementNS(SVG_NAMESPACE, "svg");
  svg.setAttribute("width", String(canvas.width));
  svg.setAttribute("height", String(canvas.height));
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("preserveAspectRatio", "none");
  const foreignObject = document.createElementNS(
    SVG_NAMESPACE,
    "foreignObject",
  );
  foreignObject.setAttribute("width", String(width));
  foreignObject.setAttribute("height", String(height));
  const styles = document.createElementNS(SVG_NAMESPACE, "style");
  styles.textContent = pseudoRules.join("\n");
  svg.append(styles, foreignObject);
  foreignObject.append(clone);

  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    new XMLSerializer().serializeToString(svg),
  )}`;
  await image.decode();

  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas unavailable");
  if (background) {
    context.fillStyle = background;
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  context.drawImage(image, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("PNG encoding failed"));
    }, "image/png");
  });
}

export async function downloadElementPng(
  element: HTMLElement,
  filename: string,
  options?: CaptureOptions,
) {
  const png = await elementToPng(element, options);
  const url = URL.createObjectURL(png);
  const link = document.createElement("a");
  link.download = filename;
  link.href = url;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
}
