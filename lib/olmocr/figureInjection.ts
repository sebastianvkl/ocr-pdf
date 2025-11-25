export interface DetectedFigureAsset {
  pageIndex: number;
  pageNumber: number;
  caption?: string;
  relativePath: string;
  width?: number;
  height?: number;
  sourceRect: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

const sanitizeAltText = (value: string): string =>
  value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").replace(/\]/g, ")").trim();

const hasContent = (value: string | undefined): value is string =>
  Boolean(value && value.trim().length > 0);

const buildFigureBlock = (
  asset: DetectedFigureAsset,
  fallbackAlt: string,
): string => {
  const caption = asset.caption?.trim();
  const alt = sanitizeAltText(caption ?? fallbackAlt);
  const lines = [`![${alt}](${asset.relativePath})`];
  if (hasContent(caption)) {
    lines.push(`*${caption!}*`);
  }
  return lines.join("\n\n");
};

const buildPageSnippet = (
  pageNumber: number,
  assets: DetectedFigureAsset[],
): string => {
  const sorted = [...assets].sort((a, b) => {
    const dy = a.sourceRect.y - b.sourceRect.y;
    if (Math.abs(dy) > 1) return dy;
    return a.sourceRect.x - b.sourceRect.x;
  });
  const body = sorted
    .map((asset, index) =>
      buildFigureBlock(asset, `Detected figure ${index + 1} on page ${pageNumber}`),
    )
    .join("\n\n");
  return `<!-- DETECTED FIGURES: PAGE ${pageNumber} -->\n${body}`;
};

const insertSnippetForPage = (
  markdown: string,
  pageNumber: number,
  snippet: string,
): string => {
  const marker = new RegExp(`<!--\\s*PAGE BREAK:\\s*${pageNumber}\\s*-->`, "i");
  const match = marker.exec(markdown);

  if (match && match.index >= 0) {
    const before = markdown.slice(0, match.index).replace(/\s*$/, "");
    const after = markdown.slice(match.index);
    return `${before}\n\n${snippet}\n\n${after}`;
  }

  const trimmed = markdown.replace(/\s*$/, "");
  if (trimmed.length === 0) {
    return `${snippet}\n`;
  }
  return `${trimmed}\n\n${snippet}\n`;
};

export interface InjectDetectedFiguresResult {
  markdown: string;
  insertedFigureCount: number;
}

export const injectDetectedFiguresIntoMarkdown = (
  markdown: string,
  assets: DetectedFigureAsset[],
): InjectDetectedFiguresResult => {
  if (assets.length === 0) {
    return { markdown, insertedFigureCount: 0 };
  }

  const missingAssets = assets.filter(
    (asset) => !markdown.includes(asset.relativePath),
  );
  if (missingAssets.length === 0) {
    return { markdown, insertedFigureCount: 0 };
  }

  const grouped = new Map<number, DetectedFigureAsset[]>();
  for (const asset of missingAssets) {
    const group = grouped.get(asset.pageNumber);
    if (group) {
      group.push(asset);
    } else {
      grouped.set(asset.pageNumber, [asset]);
    }
  }

  let updated = markdown;
  let inserted = 0;

  for (const pageNumber of [...grouped.keys()].sort((a, b) => a - b)) {
    const snippet = buildPageSnippet(pageNumber, grouped.get(pageNumber)!);
    updated = insertSnippetForPage(updated, pageNumber, snippet);
    inserted += grouped.get(pageNumber)!.length;
  }

  return {
    markdown: updated,
    insertedFigureCount: inserted,
  };
};


