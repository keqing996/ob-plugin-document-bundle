import {
  assertValidDocumentName,
  encodeMarkdownPath,
  isAttachmentFilename,
  resolveRelativeVaultPath,
  sanitizeDocumentName
} from "../src/core/path";

describe("vault path helpers", () => {
  it("keeps normal document names and sanitizes path separators", () => {
    expect(() => assertValidDocumentName("项目 Plan")).not.toThrow();
    expect(sanitizeDocumentName("Project:Plan/Brief")).toBe("Project-Plan-Brief");
  });

  it("rejects cross-platform unsafe document names", () => {
    for (const name of [".", "..", "CON", "aux.md", "Project.", "Project ", "Bad<Name", "Bad|Name", "Bad\u0000Name"]) {
      expect(() => assertValidDocumentName(name)).toThrow("Document name contains unsupported characters.");
    }
  });

  it("encodes markdown path segments without treating slashes as filename text", () => {
    expect(encodeMarkdownPath("assets/my file (100%).pdf")).toBe("assets/my%20file%20%28100%25%29.pdf");
  });

  it("distinguishes attachment filenames from notes and prose numbers", () => {
    for (const valid of ["photo.png", "photo.heic", "scan.tiff", "brief.pdf", "clip.mp4", "archive.7z", "report.docx"]) {
      expect(isAttachmentFilename(valid)).toBe(true);
    }
    for (const ignored of ["Note.md", "Board.canvas", "View.base", "Release 1.2", "Dr. Smith", "no-extension", ".hidden"]) {
      expect(isAttachmentFilename(ignored)).toBe(false);
    }
  });

  it("resolves relative paths inside the vault and rejects escaping above root", () => {
    expect(resolveRelativeVaultPath("Folder/Bundle A", "./assets/photo.png")).toBe("Folder/Bundle A/assets/photo.png");
    expect(resolveRelativeVaultPath("Folder/Bundle A", "../Shared/photo.png")).toBe("Folder/Shared/photo.png");
    expect(resolveRelativeVaultPath("Bundle A", "../Other/photo.png")).toBe("Other/photo.png");
    expect(resolveRelativeVaultPath("Bundle A", "../../outside.png")).toBeNull();
    expect(resolveRelativeVaultPath("", "../outside.png")).toBeNull();
  });
});
