/** Some Hosts report a generic MIME type, so the extension also identifies PDF files. */
export function isPdfFile(file: { path: string; mimeType: string }) {
  return (
    file.mimeType.split(";", 1)[0]?.trim().toLowerCase() === "application/pdf" ||
    /\.pdf$/i.test(file.path)
  );
}
