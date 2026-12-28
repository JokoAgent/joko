import { useEffect, useId, useRef, useState } from "react";
import { Image as Photo, Text, View } from "react-native";
import { Defs, LinearGradient, Stop } from "react-native-svg";
import {
  Folder, FolderOpen, Code, CodeXml, Terminal, SquareTerminal, Braces, FileCode,
  Files, GitBranch, GitFork as Github, Globe, Monitor, Smartphone, Tablet, Server,
  Database, Cloud, Box, Package, Layers, LayoutGrid, AppWindow, PanelsTopLeft,
  Rocket, Sparkles, Lightbulb, FlaskConical, Microscope, Atom, Cpu, CircuitBoard,
  Bug, Wrench, Hammer, Settings, Palette, Paintbrush, PenTool, Pencil,
  Camera, Image, Film, Music, Headphones, Gamepad2, BookOpen, GraduationCap,
  NotebookPen, Briefcase, Building2, ShoppingBag, ShoppingCart, CreditCard, ChartNoAxesCombined, ChartPie,
  TrendingUp, Heart, Leaf, Sprout, Mountain, Sun, Moon, Star,
  Zap, Shield, Lock, KeyRound, Users, MessageCircle, Mail, Calendar,
  CheckCheck, Target, Compass, MapPin, Coffee, type LucideIcon
} from "lucide-react-native";
import {
  parseProjectIcon, projectGradients, projectInitialsIcon, projectTints, TaskTagColor,
  type ProjectArtworkPreview, type ProjectIconColor, type ProjectSymbol, type projectTagColors
} from "@joko/contracts";
import type { MobileProjectApi } from "./mobile-projects";
import { mobileRadius } from "./mobile-surface-style";
import { mobileTaskTagColor, type MobileTaskTagColors } from "./MobileTaskTags";

let symbols: Record<ProjectSymbol, LucideIcon> | undefined;
function symbolFor(name: ProjectSymbol) {
  symbols ??= {
    Folder, FolderOpen, Code, CodeXml, Terminal, SquareTerminal, Braces, FileCode,
    Files, GitBranch, Github, Globe, Monitor, Smartphone, Tablet, Server,
    Database, Cloud, Box, Package, Layers, LayoutGrid, AppWindow, PanelsTopLeft,
    Rocket, Sparkles, Lightbulb, FlaskConical, Microscope, Atom, Cpu, CircuitBoard,
    Bug, Wrench, Hammer, Settings, Palette, Paintbrush, PenTool, Pencil,
    Camera, Image, Film, Music, Headphones, Gamepad2, BookOpen, GraduationCap,
    NotebookPen, Briefcase, Building2, ShoppingBag, ShoppingCart, CreditCard, ChartNoAxesCombined, ChartPie,
    TrendingUp, Heart, Leaf, Sprout, Mountain, Sun, Moon, Star,
    Zap, Shield, Lock, KeyRound, Users, MessageCircle, Mail, Calendar,
    CheckCheck, Target, Compass, MapPin, Coffee
  } satisfies Record<ProjectSymbol, LucideIcon>;
  return symbols[name];
}

export function projectIconPaint(color: ProjectIconColor, colors: MobileTaskTagColors): string[] {
  const solid = (name: typeof projectTagColors[number]) =>
    mobileTaskTagColor(TaskTagColor[name.toUpperCase() as Uppercase<typeof name>], colors.dark);
  if (color === "default") return [colors.ink];
  if (color in projectGradients) return projectGradients[color as keyof typeof projectGradients].map(solid);
  if (color in projectTints) return [solid(projectTints[color as keyof typeof projectTints]) + "a6"];
  return [solid(color as typeof projectTagColors[number])];
}

export function MobileProjectIcon({ value, colors, size = 22 }: {
  readonly value: string; readonly colors: MobileTaskTagColors; readonly size?: number;
}) {
  const id = "project" + useId().replace(/[^a-zA-Z0-9_-]/gu, "");
  const icon = parseProjectIcon(value);
  if (!icon) return null;
  const paint = icon.kind === "symbol" || icon.kind === "text" ? projectIconPaint(icon.color, colors) : undefined;
  const Symbol = icon.kind === "symbol" ? symbolFor(icon.name) : undefined;
  return <View accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    style={{ width: size, height: size, alignItems: "center", justifyContent: "center", borderRadius: mobileRadius.control,
      backgroundColor: paint?.[0] === "#ffffff" ? colors.muted : undefined }}>
    {icon.kind === "image" ? <Photo source={{ uri: icon.url }} style={{ width: size, height: size, borderRadius: mobileRadius.control }} />
      : icon.kind === "emoji" ? <Text allowFontScaling={false} style={{ fontSize: Math.floor(size * 0.75) }}>{icon.emoji}</Text>
      : icon.kind === "text" ? <Text allowFontScaling={false} numberOfLines={1} adjustsFontSizeToFit style={{ color: paint?.[0],
        fontSize: Math.floor(size * (Array.from(icon.text).length > 1 ? 0.52 : 0.75)), fontWeight: "700" }}>{icon.text}</Text>
      : Symbol && paint && <Symbol size={size} color={paint.length === 1 ? paint[0] : `url(#${id})`}>
        {paint.length > 1 && <Defs key={id}><LinearGradient id={id} x1="0%" y1="0%" x2="95%" y2="100%">
          {paint.map((stop, i) => <Stop key={i} offset={i / (paint.length - 1)} stopColor={stop} />)}
        </LinearGradient></Defs>}
      </Symbol>}
  </View>;
}

const waiting = new Set<() => Promise<void>>();
let reading = 0;
function advance() {
  while (waiting.size && reading < 2) {
    const next = waiting.values().next().value!;
    waiting.delete(next);
    reading++;
    void next().finally(() => { reading--; advance(); });
  }
}

export function useMobileProjectArtwork(api?: MobileProjectApi) {
  const key = api?.artwork ? JSON.stringify([api.ownerKey, api.target.version?.revision?.value.toString()]) : "";
  const latest = useRef(api); latest.current = api;
  const [found, setFound] = useState<{ key: string; art: ProjectArtworkPreview }>();
  useEffect(() => {
    const lookup = latest.current?.artwork;
    if (!key || !lookup) { setFound(undefined); return; }
    const controller = new AbortController();
    const read = async () => {
      try {
        const art = await lookup(false, controller.signal);
        if (!controller.signal.aborted && (art.kind === "none" || art.kind === "local")) setFound({ key, art });
      } catch { /* Offline projects keep their initials. */ }
    };
    waiting.add(read);
    advance();
    return () => { waiting.delete(read); controller.abort(); };
  }, [key]);
  return found?.key === key ? found.art : undefined;
}

export function MobileProjectArtwork({ api, colors }: { readonly api: MobileProjectApi; readonly colors: MobileTaskTagColors }) {
  const { projectIcon, displayName } = api.target;
  const art = useMobileProjectArtwork(projectIcon ? undefined : api);
  return <MobileProjectIcon colors={colors} value={projectIcon || (art?.kind === "local" ? art.image : projectInitialsIcon(displayName))} />;
}
