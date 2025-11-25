import { generateSegmentAssets } from "@/lib/segmentAssets";
import type { LayoutAsset, ParsedPageLayout } from "@/lib/types";

export interface ExtractFigureAssetsOptions {
  jobDir: string;
  layoutsByPage: Map<number, ParsedPageLayout>;
  pageImages: Map<number, string>;
  onLog?: (message: string) => void;
}

export interface ExtractFigureAssetsResult {
  layoutsByPage: Map<number, ParsedPageLayout>;
  assets: LayoutAsset[];
}

export const extractFigureAssets = async (
  options: ExtractFigureAssetsOptions,
): Promise<ExtractFigureAssetsResult> => {
  const { jobDir, layoutsByPage, pageImages, onLog } = options;
  const sortedPages = [...layoutsByPage.keys()].sort((a, b) => a - b);

  const updatedLayouts = new Map<number, ParsedPageLayout>();
  const allAssets: LayoutAsset[] = [];

  for (const pageIndex of sortedPages) {
    const layout = layoutsByPage.get(pageIndex);
    if (!layout) continue;

    const pageImagePath = pageImages.get(pageIndex);
    if (!pageImagePath) {
      onLog?.(
        `No rendered image found for page ${pageIndex + 1}. Skipping figure cropping.`,
      );
      updatedLayouts.set(pageIndex, layout);
      continue;
    }

    try {
      const { layout: enrichedLayout, assets } = await generateSegmentAssets({
        jobDir,
        pageIndex,
        pageImagePath,
        layout,
      });

      if (assets.length > 0) {
        onLog?.(
          `Created ${assets.length} figure asset(s) for page ${pageIndex + 1}.`,
        );
      }

      updatedLayouts.set(pageIndex, enrichedLayout);
      allAssets.push(...assets);
    } catch (error) {
      onLog?.(
        `Failed to crop figures for page ${pageIndex + 1}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      updatedLayouts.set(pageIndex, layout);
    }
  }

  return {
    layoutsByPage: updatedLayouts,
    assets: allAssets,
  };
};

