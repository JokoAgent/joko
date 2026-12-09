import { describe, expect, it } from "vitest";
import { resolveChatAbsPath, splitChatPathLineSuffix } from "./mobile-markdown-path-candidate.js";

describe("mobile markdown path anchor and Windows file:// resolution", () => {
  it("parses #L line, column, and range anchors while rejecting reversed ranges", () => {
    expect(splitChatPathLineSuffix("src/app.ts#L12")).toEqual({ href: "src/app.ts", line: 12 });
    expect(splitChatPathLineSuffix("src/app.ts#L12C5")).toEqual({ href: "src/app.ts", line: 12, column: 5 });
    expect(splitChatPathLineSuffix("src/app.ts#L12:5")).toEqual({ href: "src/app.ts", line: 12, column: 5 });
    expect(splitChatPathLineSuffix("src/app.ts#L12-L20")).toEqual({ href: "src/app.ts", line: 12 });
    expect(splitChatPathLineSuffix("src/app.ts#L12-20")).toEqual({ href: "src/app.ts", line: 12 });
    expect(splitChatPathLineSuffix("src/app.ts#L12C5-L20C10")).toEqual({ href: "src/app.ts", line: 12, column: 5 });
    expect(splitChatPathLineSuffix("src/app.ts#L20-L12")).toEqual({ href: "src/app.ts#L20-L12" });
    expect(splitChatPathLineSuffix("src/app.ts#L12C10-L12C5")).toEqual({ href: "src/app.ts#L12C10-L12C5" });
    expect(splitChatPathLineSuffix("src/app#L12.md", false)).toEqual({ href: "src/app#L12.md" });
  });

  it("strips extra leading slashes on Windows file:////C:/... only when host workdir is Windows", () => {
    expect(resolveChatAbsPath("file:////C:/Users/dev/app.ts", "C:\\Users\\dev")).toBe("C:/Users/dev/app.ts");
    expect(resolveChatAbsPath("file:////C:", "C:\\Users\\dev")).toBe("C:/");
    expect(resolveChatAbsPath("file://localhost/C:/Users/dev/app.ts", "C:\\Users\\dev")).toBe("C:/Users/dev/app.ts");
    expect(resolveChatAbsPath("file://localhost/etc/hosts", "/home/dev")).toBe("/etc/hosts");
    expect(resolveChatAbsPath("/C:/Users/dev/app.ts", "C:\\Users\\dev")).toBe("C:/Users/dev/app.ts");
    expect(resolveChatAbsPath("/C:", "C:\\Users\\dev")).toBe("C:/");
    expect(resolveChatAbsPath("file://///D:/repo/a.md", "D:\\repo")).toBe("D:/repo/a.md");
    expect(resolveChatAbsPath("file:///C:/Users/dev/app.ts", "/home/dev")).toBe("C:/Users/dev/app.ts");
    expect(resolveChatAbsPath("file:////C:/Users/dev/app.ts", "/home/dev")).toBe("//C:/Users/dev/app.ts");
    expect(resolveChatAbsPath("file:////nas/share/doc.md", "C:\\Users\\dev")).toBe("//nas/share/doc.md");
  });
});
