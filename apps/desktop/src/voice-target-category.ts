import type { VoiceInputTarget } from "@joko/contracts";

const targets: ReadonlyArray<readonly [VoiceInputTarget, RegExp, RegExp]> = [
  ["code_editor",
    /^(?:code(?: - insiders)?|visual studio code|cursor|windsurf|zed|xcode|intellij idea|idea64|webstorm|pycharm|goland|clion|android studio|sublime[ _]text)$/u,
    /^(?:com\.(?:microsoft\.vscode|todesktop\.230313mzl4w4u92|exafunction\.windsurf|apple\.dt\.xcode|jetbrains\.|sublimetext\.|google\.android\.studio)|dev\.zed\.zed)/u],
  ["terminal",
    /^(?:terminal|iterm2?|warp|ghostty|wezterm(?:-gui)?|alacritty|kitty|windowsterminal|cmd|powershell|pwsh|gnome-terminal(?:-server)?|konsole|xterm)$/u,
    /^(?:com\.(?:apple\.terminal|googlecode\.iterm2|mitchellh\.ghostty|github\.wez\.wezterm)|dev\.warp\.warp|org\.alacritty|net\.kovidgoyal\.kitty)/u],
  ["chat",
    /^(?:slack|wechat|weixin|微信|lark|feishu|飞书|discord|telegram|messages|信息|dingtalk|钉钉|(?:ms-)?teams|whatsapp)$/u,
    /^(?:com\.(?:tinyspeck\.slackmacgap|tencent\.xinwechat|electron\.lark|bytedance\.lark|hnc\.discord|apple\.mobilesms|alibaba\.dingtalkmac|microsoft\.teams)|ru\.keepcoder\.telegram|net\.whatsapp\.whatsapp)/u],
  ["email",
    /^(?:mail|邮件|outlook|spark|superhuman|mimestream|thunderbird)$/u,
    /^(?:com\.(?:apple\.mail|microsoft\.outlook|readdle\.spark|superhuman\.electron|mimestream\.mimestream)|org\.mozilla\.thunderbird)/u],
  ["document",
    /^(?:notion|obsidian|notes|备忘录|pages|microsoft word|winword|linear|figma|typora)$/u,
    /^(?:notion\.id|md\.obsidian|com\.(?:apple\.(?:notes|iwork\.pages)|microsoft\.word|linear|figma\.desktop)|abnerworks\.typora)/u],
  ["browser",
    /^(?:google chrome|chrome|chromium|safari|arc|firefox|brave|microsoft edge|msedge)$/u,
    /^(?:com\.(?:google\.chrome|apple\.safari|brave\.browser|microsoft\.edgemac)|company\.thebrowser\.browser|org\.mozilla\.firefox)/u]
];

/** Classify in Main before keeping the target. Neither value leaves this call. */
export function voiceTargetCategory(processName: unknown, bundleId: unknown): VoiceInputTarget | undefined {
  const identifier = (value: unknown) => typeof value === "string" && value.length <= 128 && !/[/\\:\u0000-\u001f]/u.test(value)
    ? value.trim().toLowerCase() : "";
  const bundle = identifier(bundleId);
  const name = identifier(processName).replace(/\.(?:app|exe)$/u, "");
  return targets.find(([, , match]) => match.test(bundle))?.[0] ?? targets.find(([, match]) => match.test(name))?.[0];
}
