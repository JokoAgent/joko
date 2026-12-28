import { useId, type JSX, type ReactNode } from "react";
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
} from "lucide-react";
import { parseProjectIcon, projectGradients, projectTints, type ProjectIconColor, type ProjectSymbol } from "@joko/contracts";

const symbols = {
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

export function projectIconPaint(color: ProjectIconColor) {
  if (color === "default") return ["currentColor"];
  if (color in projectGradients) return projectGradients[color as keyof typeof projectGradients].map(tag => `var(--task-tag-${tag})`);
  if (color in projectTints) return [`color-mix(in srgb, var(--task-tag-${projectTints[color as keyof typeof projectTints]}) 65%, var(--surface-raised))`];
  return [`var(--task-tag-${color})`];
}

export function ProjectIcon({ value, fallback }: { readonly value?: string; readonly fallback?: ReactNode }): JSX.Element {
  const gradient = useId().replace(/[^a-zA-Z0-9_-]/gu, "");
  const icon = parseProjectIcon(value);
  if (!icon) return <>{fallback}</>;
  if (icon.kind === "image") return <img alt="" className="project-icon" src={icon.url} />;
  if (icon.kind === "emoji") return <span aria-hidden="true" className="project-icon">{icon.emoji}</span>;
  const paint = projectIconPaint(icon.color);
  if (icon.kind === "text") return <span aria-hidden="true" className="project-icon project-icon--text"
    data-color={icon.color} style={{ color: paint[0] }}>{icon.text}</span>;
  const Icon = symbols[icon.name];
  return <span aria-hidden="true" className="project-icon" data-color={icon.color}>
    <Icon color={paint.length === 1 ? paint[0] : `url(#${gradient})`}>
      {paint.length > 1 && <defs><linearGradient id={gradient} x1="0%" y1="0%" x2="100%" y2="100%">
        {paint.map((color, index) => <stop key={index} offset={index / (paint.length - 1)} stopColor={color} />)}
      </linearGradient></defs>}
    </Icon>
  </span>;
}
