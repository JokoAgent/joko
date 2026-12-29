export const DESKTOP_INPUT_DENIAL =
  "SHELL_DESKTOP_INPUT_NOT_ALLOWED: Use the Computer tools for keyboard and mouse input. If they are unavailable or decline the action, stop and report the result.";

/** Also serialized into the managed Pi extension. Recognize attempted desktop
 * input without treating a source search for an API name as its invocation. */
export function isDesktopInputCommand(command: string): boolean {
  const script = command.replace(/\\\r?\n/gu, "");
  function sendsInput(text: string): boolean {
    const system = /\b(?:system events|com\.apple\.systemevents)\b/iu.exec(text);
    if (system && /\b(?:key(?:stroke| code| down| up)|click|set\s+(?:the\s+)?value|set\s+selected|perform\s+action|increment|decrement)\b/iu.test(text.slice(system.index))) return true;
    const apple = /\bosascript\b/iu.exec(text);
    if (apple && /\bkey(?:stroke| code| down| up)\b/iu.test(text.slice(apple.index))) return true;
    return /\b(?:SendKeys|SendInput|mouse_event|keybd_event|CGEventPost|CGEventCreate(?:Mouse|Keyboard|ScrollWheel)Event)\b/iu.test(text)
      || /\bCGEvent\s*\(\s*(?:mouseEventSource|keyboardEventSource|scrollWheelEvent2Source)/iu.test(text)
      || /\b(?:pyautogui|pynput|pydirectinput|robotjs|nut-js|autohotkey)\b|@nut-tree\b/iu.test(text)
      || /(?:^|[\s/\\|&;('"\x60=$])(?:cliclick|wtype|dotoolc?|xvkbd|nircmdc?)(?:\.exe)?(?=$|[\s'"])/iu.test(text)
      || /(?:^|[\s/\\|&;('"\x60=$])(?:xdotool|ydotool|xte)['"]?\s+(?:key|type|click|mousemove|mousedown|mouseup)\b/iu.test(text)
      || /(?:^|[\s/\\|&;('"\x60=$])cua-driver(?:\.exe)?['"]?\s+(?!(?:version|status|health|check[_-]permissions)\b)[a-z]/iu.test(text);
  }
  if (!sendsInput(script)) return false;

  function dataOnly(words: string[], raw: string): boolean {
    let i = 0;
    while (/^(?:sudo|command|env|time|nohup|nice|exec)$/u.test(words[i] ?? "")) i++;
    const name = words[i]?.split("/").at(-1);
    const args = words.slice(i + 1);
    if (!name || args.some(arg => /^--(?:pre|pre-glob|hostname-bin|pager|ext-diff|textconv|compress-program|exec-path|exec|upload-pack|receive-pack)(?:=|$)/u.test(arg))) return false;
    if (/^(?:rg|[efz]?grep|ag|ack|head|tail|less|more|bat|wc|nl|cut|sort|uniq|diff|jq|ls|stat|file|xxd|od|strings)$/u.test(name)) return true;
    if (name === "cat") return !/>|<</u.test(raw);
    if (name === "git") {
      if (args.some(arg => arg.startsWith("-c"))) return false;
      let j = 0;
      while (args[j]?.startsWith("-")) j += args[j] === "-C" ? 2 : 1;
      return /^(?:grep|log|show|diff|blame|commit|tag)$/u.test(args[j] ?? "");
    }
    if (/^(?:npm|pnpm|yarn|pip3?|pipx|uv|brew)$/u.test(name)) {
      return /^(?:add|install|i|info|show|view|list|ls|search|remove|uninstall|outdated)$/u.test(args.find(arg => !arg.startsWith("-")) ?? "");
    }
    if (name !== "sed") return false;
    const options = args.filter(arg => arg.startsWith("-"));
    if (!options.some(arg => arg.includes("n")) || options.some(arg => !/^-[nEr]+$/u.test(arg))) return false;
    const program = args.find(arg => !arg.startsWith("-"));
    return !!program && /^[\s0-9,;$!{}pPdDqQnN=~+^-]*$/u.test(program.replace(/\/(?:\\.|[^/\\])*\//gu, ""));
  }

  // Keep quoting and nested evaluation separate from command boundaries.
  // Read-only heads can still execute substitutions or external converters.
  let start = 0, quote = "", word = "", depth = 0, tick = false;
  const words: string[] = [];
  const executed: string[] = [];
  function endWord() {
    if (word) words.push(word);
    word = "";
  }
  for (let i = 0; i <= script.length; i++) {
    const c = script[i];
    if (c === undefined || !quote && !tick && !depth && /[;&|\n]/u.test(c)) {
      endWord();
      const raw = script.slice(start, i);
      if (!dataOnly(words, raw)) executed.push(raw);
      else if (/[$<>]\(|\x60/u.test(raw)) {
        const nested = raw.match(/[$<>]\((?:[^()]|\([^()]*\))*\)|\x60[^\x60]*\x60/gu);
        executed.push(nested?.join(" ; ") ?? raw);
      }
      words.length = 0;
      start = i + 1;
    } else if (c === "\\" && quote !== "'" && i + 1 < script.length) {
      word += script[++i];
    } else if (quote) {
      if (c === quote) quote = "";
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (/\s/u.test(c)) endWord();
    else {
      if (c === "\x60") tick = !tick;
      if (c === "(") depth++;
      if (c === ")" && depth) depth--;
      word += c;
    }
  }
  return sendsInput(executed.join(" ; "));
}
