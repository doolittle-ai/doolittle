import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

function textPdf() {
  const content = "BT /F1 12 Tf 10 150 Td (Doolittle test) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const [index, object] of objects.entries()) {
    xref += `${String(pdf.length).padStart(10, "0")} 00000 n \n`;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  return `${pdf}${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

it("extracts PDF text with the real SDK when native canvas is absent", () => {
  // Use a fresh module graph so a previously loaded native addon cannot mask a dependency.
  const probe = `
    import { readFileSync } from "node:fs";
    import { registerHooks } from "node:module";
    let canvasImports = 0;
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier.startsWith("@napi-rs/canvas")) {
          canvasImports++;
          throw new Error("Canvas is absent from the default desktop package");
        }
        return next(specifier, context);
      },
    });
    const { PdfService } = await import("@elizaos/plugin-pdf");
    const result = await new PdfService().convertPdfToTextWithOptions(readFileSync(0));
    process.stdout.write(JSON.stringify({ result, canvasImports }));
  `;
  const output = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", probe],
    {
      cwd: new URL("../../packages/agent/", import.meta.url),
      input: textPdf(),
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  expect(JSON.parse(output)).toMatchObject({
    result: { success: true, text: "Doolittle test", pageCount: 1 },
    canvasImports: 0,
  });
});
