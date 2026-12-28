import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Text, TextInput, View } from "react-native";
import { parseProjectIcon, projectIconColors, projectInitialsIcon, projectSymbols,
  type ProjectArtworkPreview, type ProjectIconColor } from "@joko/contracts";
import { pickMobilePartnerPhoto } from "./mobile-partner-avatar";
import type { MobileProjectApi } from "./mobile-projects";
import { MobileProjectIcon } from "./MobileProjectIcon";
import { ProjectButton, projectText, profileStyles as s, type ProjectControls } from "./MobileProjectControls";

export function MobileProjectIconEditor({ api, colors, locale, value, name, local, onChange, onClose }: ProjectControls & {
  readonly api?: MobileProjectApi;
  readonly value: string;
  readonly name: string;
  readonly local?: ProjectArtworkPreview;
  readonly onChange: (icon: string) => void;
  readonly onClose: () => void;
}) {
  const t = projectText(locale), ink = { color: colors.ink }, muted = { color: colors.muted };
  const initial = parseProjectIcon(value);
  const [color, setColor] = useState<ProjectIconColor>(initial && "color" in initial ? initial.color : "default");
  const [text, setText] = useState(initial?.kind === "text" ? initial.text : initial?.kind === "emoji" ? initial.emoji : "");
  const [draft, setDraft] = useState(value), [search, setSearch] = useState("");
  const [online, setOnline] = useState(false), [candidate, setCandidate] = useState<ProjectArtworkPreview>();
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => { active.current?.abort(); }, []);
  const choose = (next: string) => {
    setText(""); setDraft(next); setError(false); setCandidate(undefined); setOnline(false);
  };
  const load = async (web: boolean) => {
    if (active.current || (web && !api?.artwork)) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true); setError(false); setCandidate(undefined); setOnline(false);
    try {
      if (web) {
        const image = await api!.artwork!(true, controller.signal);
        if (!controller.signal.aborted) setCandidate(image);
      } else {
        const picked = await pickMobilePartnerPhoto(controller.signal, { edge: 192, maxBytes: 210_000 });
        if (picked && !controller.signal.aborted) choose("data:image/jpeg;base64," + picked.base64);
      }
    } catch { if (!controller.signal.aborted) setError(true); }
    finally { if (!controller.signal.aborted) { active.current = undefined; setBusy(false); } }
  };
  const typed = (input: string, tint: ProjectIconColor) => {
    const raw = input.trim();
    if (parseProjectIcon(raw)?.kind === "emoji") return raw;
    return "text:" + raw + ":" + tint;
  };
  const parsed = parseProjectIcon(draft), valid = !draft || !!parsed;
  const shown = draft || (local?.kind === "local" ? local.image : projectInitialsIcon(name));
  const fieldStyle = [s.field, ink, { borderColor: colors.border, backgroundColor: colors.surface }];
  const matches = projectSymbols.filter(symbol => symbol.toLowerCase().includes(search.trim().toLowerCase()));
  return <View style={s.section}>
    <View style={s.row}>
      {valid && <MobileProjectIcon value={shown} colors={colors} size={44} />}
      <ProjectButton colors={colors} label={t("Back", "返回")} onPress={onClose} />
      <ProjectButton primary colors={colors} label={t("Use icon", "使用图标")} disabled={busy || !valid}
        onPress={() => { onChange(draft); onClose(); }} />
    </View>
    <View style={s.row}>
      <ProjectButton colors={colors} label={t("Automatic", "自动")} selected={!draft} disabled={busy} onPress={() => choose("")} />
      <ProjectButton colors={colors} label={t("Choose photo", "选择照片")} disabled={busy} onPress={() => void load(false)} />
      {api?.artwork && <ProjectButton colors={colors} label={t("Look online", "在线查找")} disabled={busy}
        onPress={() => { setOnline(true); setCandidate(undefined); }} />}
    </View>
    {!draft && <Text style={muted}>{local?.kind === "local" ? local.source : t("Uses workspace artwork or initials.", "采用工作区图标或项目首字。")}</Text>}
    {busy && <ActivityIndicator color={colors.accent} />}
    {error && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{t("The image could not be loaded.", "无法读取图片。")}</Text>}
    {online && <View style={[s.panel, { borderColor: colors.border }]}>
      <Text style={ink}>{t("Allow the paired computer to contact the project’s public website or GitHub for an icon?",
        "允许已配对的电脑访问项目的公开网站或 GitHub 来查找图标吗？")}</Text>
      <View style={s.row}>
        <ProjectButton colors={colors} label={t("Cancel", "取消")} onPress={() => setOnline(false)} />
        <ProjectButton colors={colors} label={t("Allow once", "仅允许这次")} onPress={() => void load(true)} />
      </View>
    </View>}
    {candidate?.kind === "none" ? <Text style={muted}>{t("No icon found.", "没有找到图标。")}</Text>
      : candidate && <View style={[s.panel, { borderColor: colors.border }]}>
        <View style={s.row}><MobileProjectIcon colors={colors} size={42} value={candidate.image} />
          <Text style={[ink, s.fill]}>{candidate.source}</Text></View>
        {candidate.candidate && <Text style={muted}>{t("This is the repository owner’s avatar.", "这是仓库所有者的头像。")}</Text>}
        <ProjectButton colors={colors} label={t("Select this image", "选用这张图片")} onPress={() => choose(candidate.image)} />
      </View>}
    <Text style={[s.heading, ink]}>{t("Letters or emoji", "文字或表情")}</Text>
    <TextInput value={text} editable={!busy} maxLength={32} accessibilityLabel={t("Letters or emoji", "文字或表情")}
      placeholder={t("One or two characters, or one emoji", "一到两个字，或一个表情")} autoCorrect={false} autoCapitalize="none"
      placeholderTextColor={colors.muted} style={fieldStyle} onChangeText={input => {
        const tint = color.startsWith("gradient-") ? "default" : color;
        setColor(tint); setText(input); setDraft(input ? typed(input, tint) : "");
      }} />
    {!valid && <Text style={{ color: colors.negative }}>{t("Enter up to two letters or digits, or one emoji.", "请输入一到两个文字、数字，或一个表情。")}</Text>}
    <Text style={[s.heading, ink]}>{t("Color", "颜色")}</Text>
    <View style={s.row}>{projectIconColors.filter(tint => !text || !tint.startsWith("gradient-")).map(tint =>
      <ProjectButton key={tint} colors={colors} label={t("Color ", "颜色 ") + tint} disabled={busy || parsed?.kind === "emoji"}
        selected={tint === color} onPress={() => {
          setColor(tint);
          if (parsed?.kind === "symbol") setDraft("symbol:" + parsed.name + ":" + tint);
          else if (text) setDraft(typed(text, tint));
        }}><MobileProjectIcon value={"symbol:Palette:" + tint} colors={colors} /></ProjectButton>)}</View>
    <Text style={[s.heading, ink]}>{t("Symbols", "符号")}</Text>
    <TextInput value={search} onChangeText={setSearch} editable={!busy} maxLength={64} autoCorrect={false} autoCapitalize="none"
      accessibilityLabel={t("Search symbols", "搜索符号")} placeholder={t("Search symbols", "按英文名称搜索符号")}
      placeholderTextColor={colors.muted} style={fieldStyle} />
    {!matches.length && <Text style={muted}>{t("No matching symbols.", "没有匹配的符号。")}</Text>}
    <View style={s.row}>{matches.map(symbol => {
      const icon = "symbol:" + symbol + ":" + color;
      return <ProjectButton key={symbol} colors={colors} label={symbol} disabled={busy}
        selected={parsed?.kind === "symbol" && parsed.name === symbol} onPress={() => choose(icon)}>
        <MobileProjectIcon value={icon} colors={colors} />
      </ProjectButton>;
    })}</View>
  </View>;
}
