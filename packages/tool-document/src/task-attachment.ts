import { marked } from "marked";
import { z } from "zod";
import { markdownToDocxBuffer } from "./markdownToDocx.js";

// Before checkout the model has no authority to name a file, resolve a
// resource or include content from another location.
function selfContained(value: string): boolean {
  if (!value.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}\p{Cf}]|:\/\/|(?:file|data|javascript):|www\./iu.test(value)) return false;
  const tokens = marked.lexer(value);
  if (Object.keys(tokens.links).length) return false;
  let valid = true;
  marked.walkTokens(tokens, token => {
    if (["link", "image", "html", "def"].includes(token.type)) valid = false;
  });
  return valid;
}

const request = z.strictObject({
  format: z.enum(["txt", "md", "docx"]),
  title: z.string().max(256).refine(value =>
    Buffer.byteLength(value) <= 256 && !/[\n\r\u2028\u2029]/u.test(value) && selfContained(value)).optional(),
  content: z.string().max(256 * 1024).refine(value => Buffer.byteLength(value) <= 256 * 1024 && selfContained(value))
});

const mediaTypes = {
  txt: "text/plain", md: "text/markdown",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
};

/** Validate and capture the exact approved content before any async work. */
export function prepareTaskAttachment(input: unknown) {
  const { format, title, content } = request.parse(input);
  const fileName = "document." + format;
  return {
    format, fileName, mimeType: mediaTypes[format], title, content,
    render: async () => {
      if (format === "docx") return markdownToDocxBuffer(content, title ? { title } : {});
      const heading = title ? (format === "md" ? "# " : "") + title + "\n\n" : "";
      return Buffer.from(heading + content, "utf8");
    }
  };
}
