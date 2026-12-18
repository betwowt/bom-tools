import path from "node:path";

/** All per-project runtime outputs live under one directory next to the project sources. */
export const PROJECT_TMP_DIR_NAME = ".lcsc-tmp";

export function projectTmpDir(root: string): string {
  return path.join(root, PROJECT_TMP_DIR_NAME);
}

/** Sanitize a version/tag for use inside a file name under .lcsc-tmp. */
export function safeFileToken(value: string): string {
  const cleaned = value.trim().replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, "_");
  return cleaned || "untitled";
}
