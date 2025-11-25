/**
 * Performs light post-processing on the merged Markdown output to fix some
 * common OCR artefacts without being overly aggressive.
 */
export const cleanupMarkdown = (markdown: string): string => {
  let output = markdown.replace(/\r\n/g, "\n");

  // Remove trailing spaces that often accumulate at line endings.
  output = output.replace(/[ \t]+$/gm, "");

  // Collapse excessive blank lines down to at most two in a row.
  output = output.replace(/\n{3,}/g, "\n\n");

  // Fix simple hyphenation artefacts such as "exam-\nple".
  output = output.replace(/([A-Za-z])-\n([a-z])/g, "$1$2");

  // Replace obvious duplicate spaces between words while retaining indentation.
  output = output.replace(/(?<=\S) {2,}(?=\S)/g, " ");

  return output.trim();
};



