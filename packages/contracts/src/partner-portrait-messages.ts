import { portraitChoices, type PartnerPortrait, type PortraitField } from "./partner-portrait.js";

const en = {
  title: "Avatar Studio", edit: "Customize avatar", apply: "Use avatar", cancel: "Cancel", undo: "Undo", reset: "Reset", shuffle: "Shuffle",
  portrait: "Portrait", closeUp: "Close-up", looks: "Try a look", lock: "Lock", locked: "Locked", custom: "Custom look",
  tabs: { hair: "Hair", face: "Face", clips: "Clips", gear: "Gear", colors: "Colors" },
  fields: {
    fringe: "Bangs", tuft: "Hair tuft", ears: "Ears", hair: "Hair color", eyes: "Eye color", otherEye: "Second eye",
    blush: "Blush", glasses: "Eyewear", effect: "Lenses", left: "Left clip", right: "Right clip", head: "Headwear", bridge: "Headband",
    accent: "Left clip", rightColor: "Right clip & accents", gearColor: "Headwear & bands", frameColor: "Frame color"
  },
  hint: "Lock your favorites before shuffling.", hidden: "Remove the headpiece to reveal the ears, tuft or band underneath.",
  opaque: "Choose Clear to show the eyes again.", optic: "The scouter always uses a clear lens.", patch: "The patch covers one eye."
};
const zh: typeof en = {
  title: "伙伴造型", edit: "自定义头像", apply: "使用头像", cancel: "取消", undo: "撤销", reset: "还原", shuffle: "换一套",
  portrait: "仰视", closeUp: "特写", looks: "试穿搭配", lock: "锁定", locked: "已锁", custom: "我的搭配",
  tabs: { hair: "发型", face: "面部", clips: "发饰", gear: "装备", colors: "配色" },
  fields: {
    fringe: "刘海", tuft: "呆毛", ears: "兽耳", hair: "发色", eyes: "瞳色", otherEye: "异色瞳",
    blush: "腮红", glasses: "眼镜", effect: "镜片", left: "左发夹", right: "右发夹", head: "头饰", bridge: "发箍",
    accent: "左发夹", rightColor: "右发夹与点缀", gearColor: "头饰与发带", frameColor: "镜框色"
  },
  hint: "锁定喜欢的部件，再随机搭配。", hidden: "取下头饰可恢复下方的兽耳、呆毛或发箍。",
  opaque: "选择透明镜片即可恢复原来的眼睛。", optic: "单眼战术镜始终使用透明镜片。", patch: "海盗眼罩遮住一只眼睛。"
};
const pins = [
  "None Bars Bow Star Heart Daisy Crescent Clover Cloud Wing Diamond Gamepad Crane Bolt Paw Bandage Butterfly Leaf Ring Ribbon Buckle Jellyfish Eclipse Iris Sail Sprig Sparkle",
  "无 双杠 蝴蝶结 星形 心形 雏菊 弯月 四叶草 云朵 翅膀 菱晶 手柄 纸鹤 闪电 爪印 创可贴 蝴蝶 叶片 圆环 飘带 方扣 水母 日食 鸢尾 船帆 双叶 星芒"
] as const;
const colors = [
  "Cherry Snow Graphite Lemon Coral Lilac Blue Leaf Pink Orange Navy Sand Ice Peacock Berry Violet",
  "樱桃 雪白 石墨 柠檬 珊瑚 丁香 湖蓝 青叶 糖粉 橙黄 藏蓝 沙金 冰蓝 孔雀 莓果 堇紫"
] as const;
const eyes = ["Teal Violet Apricot Blue Pink Emerald Red Slate Amber Aqua Olive Cocoa", "青碧 藤紫 杏橙 晴蓝 玫粉 翡翠 朱红 蓝灰 琥珀 水蓝 橄榄 可可"] as const;
const labels: Record<PortraitField, readonly [string, string]> = {
  fringe: ["Swept Center_part", "斜分 中分"], tuft: ["Curl None Loop", "弧线 无 圆弧"], ears: ["None Cat", "无 猫耳"],
  hair: ["Snow Lilac Ink Peach Mint Honey Sky Ash Cocoa Rose Indigo Silver Copper Sage Plum Cream", "初雪 藤紫 夜墨 蜜桃 薄荷 蜂蜜 雾蓝 灰棕 可可 樱粉 靛青 银白 赤铜 嫩芽 梅子 奶油"],
  eyes, otherEye: ["Match " + eyes[0], "同色 " + eyes[1]], blush: ["Soft Lines Freckles Heart_marks None", "柔粉 短线 雀斑 爱心 无"],
  glasses: ["None Round_frames Wire_frames Scouter Eye_patch Clown_glasses", "无 圆框 细丝框 单眼战术镜 海盗眼罩 小丑眼镜"],
  frameColor: ["Cherry Rose Amber Champagne Mocha Ink Silver Navy Blue Jade Violet Plum", "樱桃红 玫粉 琥珀 香槟金 摩卡 墨黑 银灰 藏蓝 晴蓝 翡翠 堇紫 梅子"],
  effect: ["Clear Spirals Dollars Hearts Stars", "透明 圈圈眼 美元眼 爱心眼 星星眼"], left: pins, right: pins,
  head: ["None Sleeping_cat Octopus", "无 睡猫 小章鱼"], bridge: ["None Classic Bow_band Comet", "无 弧形发箍 蝴蝶发带 流星链"],
  accent: colors, rightColor: colors, gearColor: colors
};

export function partnerPortraitMessages(locale: string) {
  const chinese = locale === "zh-CN";
  const text = chinese ? zh : en;
  return {
    ...text,
    name: (look: { en: string; zh: string }) => chinese ? look.zh : look.en,
    choice: (field: PortraitField, id: string) => {
      const index = (portraitChoices[field] as readonly string[]).indexOf(id);
      return labels[field][chinese ? 1 : 0].split(" ")[index]?.replaceAll("_", " ") ?? id;
    },
    note: (value: PartnerPortrait) => {
      if (value.head !== "none" && (value.ears !== "none" || value.bridge !== "none" || value.tuft !== "none")) return text.hidden;
      if (value.glasses === "optic") return text.optic;
      if (value.glasses === "pirate") return text.patch;
      return value.effect !== "none" ? text.opaque : text.hint;
    }
  };
}
