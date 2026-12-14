import { ConversationController } from "@/agent";

/** A real the Host file screen over stat/read protocol replies; no Server, account or native agent. */
export function filePreviewFixture() {
  const controller = new ConversationController(crypto.randomUUID(), "codex");
  const requests: { type: string; path?: string; mode?: string }[] = [];
  controller.connect({
    call: async (_method, args) => {
      const request = args[0] as {
        type: string;
        requestId: string;
        subscriptionId?: string;
        path?: string;
        mode?: string;
      };
      requests.push(request);
      const path = request.path ?? "report.PDF";
      const binary = /\.(pdf|zip)$/i.test(path);
      const kind = binary ? "binary" : "text";
      const mimeType = /\.pdf$/i.test(path)
        ? "application/pdf"
        : binary
          ? "application/zip"
          : "text/markdown";
      const version = {
        status: "ready",
        cwd: "/fixture",
        path,
        size: 1200,
        modifiedAt: "2026-11-04T00:00:00Z",
        revision: "fixture-1",
        kind,
        mimeType,
      };
      if (request.type === "fs.file.subscribe.request")
        return {
          messages: [
            {
              type: "fs.file.subscribe.response",
              payload: {
                requestId: request.requestId,
                subscriptionId: request.subscriptionId,
                initial: version,
              },
            },
          ],
        };
      if (request.type === "fs.file.unsubscribe.request")
        return {
          messages: [
            {
              type: "fs.file.unsubscribe.response",
              payload: { requestId: request.requestId, subscriptionId: request.subscriptionId },
            },
          ],
        };
      if (request.type === "file_explorer_request")
        return {
          messages: [
            {
              type: "file_explorer_response",
              payload: {
                requestId: request.requestId,
                cwd: "/fixture",
                path,
                mode: request.mode,
                error: null,
                directory: null,
                file: {
                  path,
                  kind,
                  encoding: binary ? "base64" : "utf-8",
                  content: binary ? "" : "# 원본 파일 화면\n\nDocument preview",
                  mimeType,
                  size: 1200,
                  modifiedAt: version.modifiedAt,
                  revision: version.revision,
                },
              },
            },
          ],
        };
      return { messages: [] };
    },
    openFile() {},
    openSubagent: async () => {},
    notify() {},
  });
  controller.setCwd("/fixture");
  controller.setWorkspaceFeatures({ workspaceFileEditing: true, fsEntryOps: true });
  controller.setWorkspaceConnected(true);
  return { controller, requests };
}

/** Small two-page PDF with standard fonts, vector art and a landscape second page. */
export function previewPdfBytes() {
  const drawing = (title: string, width: number, height: number) =>
    `q 0.92 0.96 1 rg 0 0 ${width} ${height} re f Q\nBT /F1 28 Tf 48 ${height - 64} Td (${title}) Tj ET\nBT /F1 14 Tf 48 ${height - 104} Td (Stoa PDF preview - read, zoom and change pages.) Tj ET\n0.08 0.45 0.90 rg 48 80 ${width - 96} ${height - 240} re f\n`;
  const streams = [
    drawing("PDF preview / page 1", 612, 792),
    drawing("Landscape / page 2", 792, 612),
  ];
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 792 612] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...streams.map((stream) => `<< /Length ${stream.length} >>\nstream\n${stream}endstream`),
  ];
  let pdf = "%PDF-1.7\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}
