import type { AdapterContext, PromptInput } from "@joko/core";
import { nativeHandoffPriorInput } from "./native-mobile-handoff-fixture.js";
import { NativeMobileModelAdapter } from "./native-mobile-model-fixture.js";
import { nativeWallpaperPrompt, nativeWallpaperReply } from "./native-mobile-wallpaper-fixture.js";

export class PdfTaskAdapter extends NativeMobileModelAdapter {
  override async send(input: PromptInput, context: AdapterContext): Promise<void> {
    this.sendCalls.push(input);
    await context.emit({ type: "message_complete", role: "user", blocks: [{ kind: "text", text: input.text }],
      nativeHistory: { identity: { entryId: "ios-user-" + this.sendCalls.length } } });
    const text = input.text === nativeWallpaperPrompt ? nativeWallpaperReply
      : input.text === nativeHandoffPriorInput ? "The obsidian hinge is recorded." : "[Reference PDF](./docs/manual.pdf)";
    await context.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text }] });
    await context.emit({ type: "done", outcome: "completed" });
  }
}
