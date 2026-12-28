import { decodePartnerPortrait, encodePartnerPortrait, portraitChoices, type PartnerPortrait } from "./partner-portrait.js";

// Canonical, self-contained AVATAR.svg bytes for the Partner Home and clients.
// Coordinates and paint always come from this version, never from a wire string.
type Look = PartnerPortrait;
type Paint = readonly [base: string, shade: string, inside: string];
const hair: Record<Look["hair"], Paint> = {
  snow: ["#fffef7", "#dfd9de", "#b9aeb9"],
  lilac: ["#dccbea", "#bdacdb", "#9d8fc7"],
  ink: ["#45465c", "#343448", "#25263a"],
  peach: ["#ffceb4", "#fcab93", "#c77772"],
  mint: ["#d2eee2", "#a1bfc7", "#7d9c9d"],
  honey: ["#ffdb86", "#efb45e", "#c08150"],
  sky: ["#cddff7", "#a3bde5", "#788ec1"],
  ash: ["#c9bbaf", "#ad998e", "#7d6a64"],
  cocoa: ["#9a6954", "#784b43", "#583540"],
  rose: ["#ffbfd2", "#e692b1", "#b36b92"],
  indigo: ["#5361a1", "#3e4987", "#282e62"],
  silver: ["#edf0f7", "#c8d0e0", "#969fb6"],
  copper: ["#ed9462", "#d06a46", "#934639"],
  sage: ["#bed097", "#93ab7f", "#62836c"],
  plum: ["#855175", "#653c63", "#432746"],
  cream: ["#ffefcc", "#f0d7ae", "#c9ab93"]
};
const dyes: Record<Look["accent"], string> = {
  cherry: "#d83948",
  white: "#fffefd",
  graphite: "#343348",
  lemon: "#f6ca52",
  coral: "#f57967",
  lilac: "#b69ae3",
  blue: "#5584d9",
  green: "#56ab82",
  pink: "#fa87b7",
  orange: "#ff9800",
  navy: "#364980",
  sand: "#ddbb8b",
  ice: "#98ddf8",
  peacock: "#27959e",
  berry: "#9b3862",
  violet: "#7651b5"
};
const inks: Record<Look["eyes"], string> = {
  teal: "#289a9f",
  violet: "#9c81bf",
  apricot: "#ec885d",
  blue: "#669bd4",
  pink: "#e377a1",
  emerald: "#4b9e83",
  red: "#cf5667",
  slate: "#525673",
  gold: "#df9c30",
  aqua: "#57bdd3",
  olive: "#819b50",
  brown: "#956653"
};
const frameColors: Record<Look["frameColor"], string> = {
  cherry: "#df304c", rose: "#df568d", amber: "#dd831c", champagne: "#dcb389", mocha: "#895441", ink: "#292735",
  silver: "#8592ad", navy: "#354785", blue: "#307cce", jade: "#188c85", violet: "#8554ca", plum: "#903268"
};
export function portraitSwatch(field: keyof Look, value: string): string | undefined {
  if (field === "frameColor") return Object.hasOwn(frameColors, value) ? frameColors[value as Look["frameColor"]] : undefined;
  if (field === "hair") return Object.hasOwn(hair, value) ? hair[value as Look["hair"]][0] : undefined;
  if (field === "eyes" || field === "otherEye") return Object.hasOwn(inks, value) ? inks[value as Look["eyes"]] : undefined;
  if (["accent", "rightColor", "gearColor"].includes(field) && Object.hasOwn(dyes, value)) return dyes[value as Look["accent"]];
  return undefined;
}

const path = (fill: string, d: string) => `<path fill="${fill}" d="${d}"/>`;
const line = (stroke: string, width: number, d: string) =>
  `<path fill="none" stroke="${stroke}" stroke-linecap="round" stroke-linejoin="round" stroke-width="${width}" d="${d}"/>`;
const oval = (fill: string, cx: number, cy: number, rx: number, ry = rx) =>
  `<ellipse fill="${fill}" cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}"/>`;
const group = (transform: string, body: string) => (body ? `<g transform="${transform}">${body}</g>` : "");
const cream = "#fff8e6",
  blush = "#fdd0be",
  shade = "#e9c2b2";
const skin = "url(#milk)";
const gradients = `<defs>
<radialGradient id="milk" cx="47%" cy="57%" r="62%"><stop stop-color="#fef8e6"/><stop offset="1" stop-color="#fff7e2"/></radialGradient>
<radialGradient id="porcelain" cx="51%" cy="69%" r="53%"><stop stop-color="#fcf5f0"/><stop offset="1" stop-color="#faeae4"/></radialGradient>
<linearGradient id="neck" x1="30%" y1="0%" x2="53%" y2="100%"><stop stop-color="#dcb5a7"/><stop offset=".46" stop-color="#eac2b1"/><stop offset="1" stop-color="#ecc3b1"/></linearGradient>
<linearGradient id="shade" x2="0%" y2="100%"><stop stop-color="#25241c"/><stop offset="1" stop-color="#080805"/></linearGradient>
</defs>`;
const under = (body: string, ox = 1.6, oy = 4) => group(`translate(${ox} ${oy})`, body);
const prop = (x: number, y: number, a: number, zoom: number, s: string) => group(`translate(${x} ${y}) rotate(${a}) scale(${zoom})`, s);
const ovalEye = (ink: string, g: string, highlight: boolean) =>
  group(
    g,
    path(ink, "M-11.65-.1C-11.65-11.9-10.15-18.95-.4-19C9.2-19.05 11.7-12.8 11.7-.35C11.7 12.2 10.1 19 .2 19C-9.85 19-11.65 11.75-11.65-.1Z") +
      (highlight ? '<path fill="white" opacity=".068" d="M-11.6 4Q-1 3 11.6 4C11.2 13.8 9.7 19 .2 19C-9.4 19-11.2 12.7-11.6 4Z"/>' : "")
  );
function peach(v: Look, color = blush) {
  if (v.blush === "none") return "";
  if (v.blush === "hearts") return path(color, "M0 10Q-21-3-13-9Q-6-14 0-5Q9-16 14-7Q20 0 0 10Z");
  return (
    oval(color, 0, 0, 15, 9) +
    (v.blush === "freckles"
      ? oval("#e69f88", -7, -1, 1.8) + oval("#e69f88", 1, 3, 1.6) + oval("#e69f88", 7, -2, 2)
      : v.blush === "stripes"
        ? line("#efaa9a", 2, "M-7 3L-4-3M-1 3L2-3M5 3L8-3")
        : "")
  );
}

function pin(id: Look["left"], c: string, light = "#fff1bd"): string {
  switch (id) {
    case "none":
      return "";
    case "jelly":
      return (
        path(c, "M-15 0C-14-19 10-19 16-3L17 2Q11 8 6 4Q1 11-5 5Q-17 10-15 0Z") +
        path(light, "M-9-5Q-6-12 0-10Q-6-7-9-5Z") +
        path(c, "M-10 3C-18 17-11 19-17 25Q-9 24-9 16Q-8 9-5 7ZM2 5Q-4 18 2 23Q2 12 7 6Z")
      );
    case "eclipse":
      return (
        oval(c, 0, 0, 16) + path(light, "M6-15C-10-11-8 11 12 11C-6 28-29-11 6-15Z") + path(light, "M8-11Q9-6 15-5Q9-4 8 3Q7-4 1-5Q7-6 8-11Z")
      );
    case "iris":
      return (
        pairSmall(path(c, "M-2 0Q-25-27-19-6Q-17 2-9 1Q-19 5-12 14Q-5 19 0 2Z") + path(light, "M-15-9L-4-1Q-13-3-15-9Z")) +
        oval(light, 0, 0, 3.8, 6)
      );
    case "sail":
      return path(c, "M-22 8L-11 15L13 14L21 6Z") + path(c, "M-3-17L-18 4L-3 3Z") + path(light, "M0-12L0 4L16 3Z");
    case "leafDuo":
      return path(c, "M-2 11Q-25 8-20-10Q-5-8-2 11ZM0 11Q-2-15 18-16Q20 4 0 11Z") + oval(light, -1, 9, 5);
    case "rays":
      return path(c, "M0-21Q0-5 19 0Q0 3 0 21Q-1 3-18 0Q0-3 0-21Z") + oval(light, 0, 0, 5);
    case "crane":
      return (
        path(c, "M-22-17L-3-7L4 3L11-13L15-14L22-10L15-10L12 8L-1 14L-23 3L-10 2Z") +
        path("#ffe497", "M-23 3L-6 5L2 12L-1 14Z") +
        `<path opacity=".2" d="M-11 2L1 5L2 12L12 8L15-10L10-13L3 3Z"/>`
      );
    case "gamepad":
      return (
        path(c, "M-12-10H12Q19-9 20 10Q19 17 10 9L6 5H-6L-11 10Q-21 17-20 8Q-19-9-12-10Z") +
        line("#fff", 3, "M-13-1H-5M-9-5V3") +
        oval("#fff", 9, 0, 3)
      );
    case "bars":
      return path(c, "M-14-10H14V-3H-14ZM-14 3H14V10H-14Z");
    case "star":
      return path(c, "M0-18L5-6L18-5L8 4L11 17L0 10L-12 17L-8 4L-18-5L-5-6Z");
    case "heart":
      return path(c, "M0 16Q-24 0-13-11Q-6-17 0-8Q8-18 15-10Q23-1 0 16Z");
    case "bow":
      return path(c, "M0-4Q-20-20-18-5L-15 12Q-10 14 0 4Q15 16 17 10L19-9Q17-17 0-4Z") + oval(cream, 0, 0, 4);
    case "moon":
      return path(c, "M5-16Q-7-1 14 9A16 16 0 1 1 5-16Z");
    case "circle":
      return oval(c, 0, 0, 15);
    case "daisy":
      return [0, 72, 144, 216, 288].map((a) => group("rotate(" + a + ")", oval(c, 0, -10, 7, 9))).join("") + oval("#f5be59", 0, 0, 6);
    case "diamond":
      return path(c, "M0-19L14 0L0 19L-14 0Z");
    case "bolt":
      return path(c, "M-4-17H12L3-4H14L-9 19L-4 4H-15Z");
    case "butterfly":
      return pairSmall(path(c, "M0-2Q-22-23-18-5Q-16 1-10 3Q-18 18-4 13L0 6Z"));
    case "paw":
      return oval(c, 0, 6, 12, 9) + oval(c, -13, -4, 4) + oval(c, -5, -11, 5) + oval(c, 5, -11, 5) + oval(c, 13, -4, 4);
    case "leaf":
      return path(c, "M-13 12Q-16-13 16-14Q18 14-13 12Z");
    case "cloud":
      return oval(c, 0, -3, 12) + oval(c, -10, 3, 9) + oval(c, 10, 3, 9);
    case "wing":
      return path(c, "M18-12L-19-9L-8 12Q23 11 11 3L6 2Q20-1 14-6Z");
    case "clover":
      return pairSmall(oval(c, 8, 8, 8.5) + oval(c, 8, -8, 8.5));
    case "bandage":
      return line(c, 14, "M-13 0H13") + path(cream, "M-5-5H5V5H-5Z");
    case "ribbon":
      return path(c, "M-13-14H13V17L0 8L-13 17Z");
    case "square":
      return path(c, "M-13-13H13V13H-13Z");
  }
}
function pairSmall(body: string): string {
  return body + group("scale(-1 1)", body);
}

// Separate pose masters. Never move, reflect, scale or recolor these when changing a look.
const jaw =
  "M453 1198C559 927 659 813 756 574Q1068 358 1356 676C1465 782 1547 946 1585 1020C1615 1076 1647 1143 1654 1167C1685 1251 1685 1335 1670 1391C1651 1483 1574 1574 1494 1629C1396 1658 1287 1692 1150 1715.6C1067 1729 991 1736.4 921 1736.4C807 1736.4 702 1720 593 1671C501 1584 427 1385 453 1198Z";
const jawShade =
  "M390 1391Q544 1620 734 1587L1526 1608C1437 1676 1313 1734 1231 1773C1219 1779 1212 1785 1208 1801C1198 1840 1191 1885 1188 1921Q1018 1977 871 2029L679 1944C706 1910 731 1810 734 1767Q735 1763 731 1762C511 1695 454 1601 390 1391Z";
const throat =
  path("#fff7e2", "M744 1714L1204 1797C1194 1855 1179 1970 1188 2030Q1191 2048 1199 2054H686Z") +
  path("url(#neck)", jawShade) +
  path("#fffefe", "M230 2054C352 1984 432 1999 496 1973L698 1954L920 2054ZM1187 1981C1248 1986 1307 2023 1376 2054H1269Q1252 2003 1187 1981Z");
const profileBase = throat + path("#fff1d4", "M265 1372C121 1371 119 1584 289 1644L402 1550Z") + path(skin, jaw);
const closeBase = path(
  "url(#porcelain)",
  "M43 788C76 518 302 339 517 376C789 423 902 725 858 964C838 1079 797 1200 706 1295L107 1301C50 1174 1 949 43 788Z"
);

function rims(v: Look, close: boolean) {
  return v.glasses === "none" ? "" : wireFrames(v, close);
}
function features(v: Look, close: boolean) {
  const high = !close;
  const l = inks[v.eyes],
    r = inks[v.otherEye === "match" ? v.eyes : v.otherEye];
  const flush = peach(v, close ? "#fcd7d4" : blush);
  return close
    ? "" +
        (v.glasses === "pirate" ? "" : ovalEye(l, "translate(256 772) rotate(19) scale(4.6 5.44)", high)) +
        ovalEye(r, "translate(676 920) rotate(19) scale(4.4 5.34)", high) +
        prop(125, 908, 21, 4.55, flush) +
        prop(713, 1084, 21, 4.42, flush)
    : "" +
        (v.glasses === "pirate" ? "" : ovalEye(l, "translate(829 1002) rotate(-18) scale(7.79 7.44)", high)) +
        ovalEye(r, "translate(1403 927) rotate(-21) scale(5.69 6.55)", high) +
        prop(735, 1264, -18, 8.03, flush) +
        prop(1547, 1096, 23, 5.19, flush);
}

function hairLight([c, h, d]: Paint) {
  return `<defs>
<linearGradient id="tress" x1="13%" y1="0%" x2="46%" y2="100%"><stop stop-color="${c}"/><stop offset=".69" stop-color="${c}"/><stop offset="1" stop-color="${h}" stop-opacity="1"/></linearGradient>
<linearGradient id="strands" x1="3%" y1="0%" x2="68%" y2="97%"><stop stop-color="${h}"/><stop offset=".53" stop-color="${h}"/><stop offset="1" stop-color="${d}"/></linearGradient>
<linearGradient id="nape" x1="70%" y1="34%" x2="72%" y2="100%"><stop stop-color="${d}"/><stop offset=".76" stop-color="${d}"/><stop offset="1" stop-color="${h}"/></linearGradient>
</defs>`;
}
function profileHair(v: Look, [c, h]: Paint) {
  const inner = "url(#nape)";
  const back =
    path(c, "M-66 793C68 488 522 271 797 268C1248 195 1544 521 1642 828C1768 1173 1820 1527 1767 1801Q1787 1934 1826 2074H-68Z") +
    path(inner, "M48 1327L406 828L1511 640L1706 1426L1701 2064H100Q163 1903 133 1695Z") +
    path(h, "M1458 1512Q1552 1750 1548 2069H1739L1681 1295Z") +
    path(
      c,
      "M1563 919C1670 1032 1694 1492 1653 1770Q1631 1951 1568 2079H1645Q1717 1999 1744 1891L1720 2068H1804C1751 1795 1855 1568 1713 1110Z"
    );
  const side =
    "M510 1047Q523 1106 534 1145C580 1326 685 1525 817 1550C748 1563 647 1521 556 1453C612 1662 672 1893 793 2111H532C434 1953 401 1883 353 1663Q371 1878 447 2080H337C258 1660 204 1519 177 1188L161 983C160 1353 110 1476 179 1585C211 1826 112 2051 105 2092H-48L-59 882Z";
  // The cut line and its cast shadow share a path, so the forehead cannot show through joins.
  const bang =
    v.fringe === "swept"
      ? "C1300 716 1293 798 1267 869Q1255 800 1223 768Q1236 860 1263 901Q1090 923 941 728Q976 836 1053 905C924 854 797 704 774 580"
      : "Q1258 762 1320 831Q1184 789 1082 668Q1058 774 1126 880Q982 786 962 596C879 771 735 847 596 892";
  const tip = v.fringe === "parted" ? "Q668 827 707 760Q622 986 534 1145" : "Q708 847 534 1145";
  const edge = "M1554 1039C1579 854 1335 657 1248 612" + bang + tip + "L239 1040L241 535Q982 78 1473 530Z";
  const outline =
    "M-70 824C21 605 255 425 508 322C631 271 705 246 807 266C1014 185 1444 344 1619 602C1712 739 1779 905 1707 1092C1778 1350 2047 1674 1907 2090L1851 2081C1979 1749 1712 1400 1638 1132C1705 997 1631 822 1616 797C1652 968 1574 1033 1554 1039C1579 854 1335 657 1248 612" +
    bang +
    tip +
    "L197 1076L-63 1172Z";
  const locks =
    v.fringe === "swept"
      ? path(h, "M735 425C761 588 714 810 607 1009Q746 778 774 580Z") +
        path(h, "M1181 691Q1254 744 1267 869Q1255 800 1223 768Q1203 728 1181 691Z")
      : path(h, "M965 421Q898 692 596 892C724 799 915 735 965 421Z");
  const cast = `<defs><clipPath id="faceArea">${path("#fff", jaw)}</clipPath></defs><g clip-path="url(#faceArea)">${under(path(shade, edge), 6, 46)}</g>`;
  const front =
    path("#e8bfad", "M504 1322L647 1692L559 1658L370 1339Z") +
    cast +
    path(shade, "M414 1094C549 1289 662 1535 817 1550C753 1588 671 1563 606 1529Q592 1521 598 1540Q617 1620 647 1692L481 1629Z") +
    path(h, "M160 982Q126 1273 151 1513Q145 1413 209 1384L193 1085Z") +
    path(c, outline) +
    path(c, side) +
    locks +
    path(h, "M115 682C15 810-43 1009-46 1206Q-8 880 115 682Z") +
    path(h, "M185 1553C173 1694 198 1806 134 1969Q186 1856 185 1553Z") +
    path(h, "M1585 1017Q1653 960 1616 797C1693 946 1693 1087 1654 1167Q1620 1086 1585 1017Z") +
    path(h, "M698 1916Q659 1878 633 1837L737 2067H775Z") +
    path(h, "M358 1666Q406 1868 548 2069L465 2064Q381 1850 358 1666Z") +
    path(c, "M318 1575Q464 1992 588 2094H539Q390 1844 318 1575Z") +
    path(c, "M682 1902Q773 2019 822 2065H779Z") +
    path("url(#strands)", "M795 287C632 319 462 734 554 1107L534 1145C421 674 600 249 795 287Z") +
    path(h, "M894 298C1011 253 1196 311 1376 511C1170 332 1004 289 894 298Z") +
    path("url(#strands)", "M1085 409C1360 618 1514 815 1557 962C1550 768 1321 553 1085 409Z") +
    path(h, "M161 1001C172 731 293 513 452 397Q167 562 161 1001Z") +
    path(h, "M377 1202C428 1314 482 1399 556 1453Q563 1485 579 1539C487 1448 432 1352 377 1202Z") +
    path(c, "M1442 455C1762 725 1870 1000 1713 1168C1907 1037 1769 655 1442 455Z");
  return { back, front };
}

function closeHair(v: Look, [c, h]: Paint) {
  const inner = "url(#nape)";
  const back =
    path(
      c,
      (v.ears === "cat" ? "M-36 499C122 409 412 83 808 416" : "M-36 518C87 226 555 48 808 416") +
        "C1053 714 1001 820 1099 1020Q1136 1098 1118 1220H-20Z"
    ) + path(inner, "M-32 703L729 439Q945 613 1018 995L1069 1230H-4Z");
  const lineCut =
    v.fringe === "swept"
      ? "M-35 748C121 732 303 574 398 480C378 589 371 728 439 792Q424 722 443 662C455 745 495 809 538 831Q562 814 567 768L561 832C616 766 644 689 635 630Q689 748 647 844Q711 804 746 689Q742 762 712 818Q780 762 786 624Q835 741 852 854"
      : "M-35 746C138 696 307 559 427 378C368 548 404 709 487 794Q472 723 494 661Q525 796 667 844Q636 777 637 724Q680 752 695 791Q754 692 716 518Q785 717 852 854";
  const bang = lineCut + "L914 671Q811 236 527 206L114 249Z";
  const silhouette =
    (v.ears === "cat" ? "M-55 440Q265 70 532 199" : "M-55 269C140 127 399 63 532 199") +
    "C658 93 1005 368 1053 754C1090 971 978 1093 979 1234L936 1232C983 990 914 852 923 787C937 978 906 1101 772 1143C851 1070 871 926 852 854Q835 728 823 648L721 510Q537 311 407 319L109 590C47 735 15 1005 147 1067Q72 1057 32 987C28 1091 86 1159 130 1179Q55 1174 26 1110Q-5 1171 13 1218H-72Z";
  const detail =
    v.fringe === "swept"
      ? path(h, "M116 687C277 575 386 455 427 365L398 480C326 550 231 640 116 687Z") +
        path("url(#strands)", "M466 509Q437 646 488 777C452 722 453 701 443 662Q442 579 466 509Z") +
        path(h, "M614 429Q693 590 668 751L635 630C644 548 633 481 614 429Z") +
        path(h, "M746 603C752 648 759 759 712 818Q742 762 746 689Z")
      : path(h, "M166 622Q351 486 446 308L427 378Q328 528 166 622Z") + path(h, "M717 518Q751 651 696 790Q756 701 717 518Z");
  const front =
    under(path("#efcec1", bang), -6, 32) +
    path(h, "M773 523Q849 676 852 854L773 590Z") +
    path(c, bang) +
    path(c, silhouette) +
    detail +
    path(h, "M931 564Q984 651 1029 837Q1014 669 931 564Z") +
    path(c, "M949 798C974 957 915 1093 850 1221H899C991 1102 1003 940 949 798Z") +
    (v.ears === "cat" ? "" : path(h, "M-3 503Q55 361 124 302Q47 405-16 566Z") + path(h, "M75 366C190 202 373 90 469 191Q220 161 75 366Z")) +
    path(h, "M16 913Q30 999 147 1067Q33 1034 16 913Z") +
    path(h, "M224 485C313 318 404 193 496 219C403 265 285 395 224 485Z") +
    path(h, "M549 249C612 160 784 366 846 577C763 403 650 275 549 249Z") +
    path(h, "M772 1143C911 1070 935 834 877 691C907 880 879 1048 772 1143Z") +
    path(c, "M869 439C1107 757 1158 908 1064 981Q1230 911 869 439Z");
  return { back, front };
}

/** A standalone pin for the choice grid. Both the shape and paint come from
 * our registry, never from text supplied over the connection. */
export function partnerPinSvg(id: string): string | undefined {
  if (id === "none" || !(portraitChoices.left as readonly string[]).includes(id)) return;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="-25 -25 50 50">${pin(id as Look["left"], "#7078a8", "#ffcc6d")}</svg>`;
}

function decoration(v: Look, close: boolean) {
  const a = dyes[v.accent],
    b = dyes[v.rightColor];
  const left = pin(v.left, a, a === b ? "#fff1bd" : b);
  const right = pin(v.right, b, a === b ? "#fff1bd" : a);
  if (v.bridge !== "none")
    return close
      ? prop(168, 498, 15, 5.25, left) + prop(663, 511, 19, 4.2, right)
      : prop(401, 706, -13, 9.4, left) + prop(1116, 608, 19, 5.9, right);
  if (close) return prop(174, 474, 13, v.ears === "cat" ? 5.35 : 6.3, left) + prop(794, 458, 22, v.left === "none" ? 6.5 : 4.7, right);
  const near = v.head === "kitten" ? prop(449, 716, -12, 9, left) : prop(396, 640, -12, 10.4, left);
  return near + prop(1370, 501, 23, v.left === "none" ? 9.3 : 7.3, right);
}

export function partnerPortraitSvg(id: string, close = false): string {
  const selected = decodePartnerPortrait(id);
  if (!selected) throw new RangeError("Invalid partner portrait");
  const v = selected.head === "none" ? selected : { ...selected, bridge: "none" as const, ears: "none" as const };
  const art = hair[v.hair];
  const { back, front } = close ? closeHair(v, art) : profileHair(v, art);
  const bg = path(close ? "#171719" : "url(#shade)", "M-50 0H2120V2050H-50Z");
  const ears = v.ears === "cat";
  // The left ear in the close-up meets the fringe in front of the side locks.
  const body =
    bg +
    (ears ? catEars(close, art) : "") +
    back +
    (close ? closeBase : profileBase) +
    front +
    (close && ears ? catLeft(art) : "") +
    features(v, close) +
    (v.head === "none" ? tuft(v, close, art) : "") +
    band(v, close) +
    headgear(v, close) +
    decoration(v, close) +
    rims(v, close);
  const prefix = `${encodePartnerPortrait(v)}-${Number(close)}-`;
  const box = close ? "0 0 1195 1195" : "-37 0 2048 2048";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="${box}">${gradients}${hairLight(art)}${body}</svg>`
    .replaceAll('id="', `id="${prefix}`)
    .replaceAll("url(#", `url(#${prefix}`);
}

function kitten(c: string, tag: string, rim: string, inner: string, fur: string) {
  return (
    path(c, rim) +
    path("#f8c3c4", inner) +
    `<defs><clipPath id="${tag}">${path("#fff", inner)}</clipPath></defs><g clip-path="url(#${tag})">${path("url(#strands)", fur)}</g>`
  );
}
function catLeft(p: Paint) {
  const [c, h] = p;
  return (
    group("translate(591 153) rotate(12) scale(-1 1) rotate(-12) translate(-591 -153)", catClose(p, "pinkLeft")) +
    path(c, "M-36 413C54 310 168 207 333 171L197 263L-28 583Z") +
    path(h, "M155 311C241 222 375 139 478 191Q337 182 155 311Z")
  );
}
function catClose([c]: Paint, tag = "pinkRight") {
  return kitten(
    c,
    tag,
    "M770 310C888 261 1016 238 1077 254Q1100 260 1103 287C1117 431 1077 547 1015 631Q934 481 770 310Z",
    "M898 393C950 351 1034 296 1060 295Q1069 295 1070 310C1076 383 1056 492 1013 577Q966 471 898 393Z",
    tag === "pinkLeft"
      ? "M912 383Q972 345 1011 398Q987 392 970 402Q1010 402 1031 461Q1011 435 997 436Q1025 470 998 529L878 430Z"
      : "M885 398Q952 353 1011 398Q981 396 961 408Q1006 432 1021 479Q1005 466 982 458Q1008 505 994 543L876 509Z"
  );
}

function catEars(close: boolean, art: Paint) {
  if (close) return catClose(art);
  const full = (name: string) =>
    kitten(
      art[0],
      name,
      "M-31 34C-42-5-38-31-32-37C-25-43 4-33 31-10L10 15Z",
      "M-26 27Q-36-5-29-28Q-27-33-22-30Q-3-24 16-6Q-10 5-26 27Z",
      "M19-8Q-4-29-21-19Q-15-19-11-16Q-22-15-27-5Q-22-8-18-8Q-26 0-25 13L5 20Z"
    );

  return prop(351, 480, -2, 8.4, full("nearEar")) + prop(1332, 450, -7, 7.8, group("scale(-1 1)", full("farEar")));
}
function tuft(v: Look, close: boolean, [c]: Paint) {
  switch (v.tuft) {
    case "curl":
      return close && v.ears === "cat"
        ? path(c, "M535 213Q490 124 435 135C493 104 561 133 553 213Z")
        : close
          ? path(c, "M525 241C467 42 310 37 235 77C315-43 725 32 553 199Z")
          : path(c, "M861 296Q829 181 682 238C756 146 924 187 873 297Z");
    case "loop":
      return prop(
        close ? 507 : 842,
        close ? 260 : 321,
        close ? 12 : -9,
        close ? 4.7 : 7.8,
        path(c, "M0 4C-12-47-57-48-57-15C-74-51-20-64 2-1Z")
      );
    case "none":
      return "";
  }
}

function band(v: Look, close: boolean) {
  if (v.bridge === "none") return "";
  const ribbon = v.bridge === "veil";
  const dye = dyes[v.gearColor],
    blaze = dyes[v.rightColor];
  const c = dye,
    dark = blend(c, "#140923", 0.59),
    lit = blend(c, "#ffebed", 0.18);
  const silk = palette("silk", [blend(c, dark, 0.35), lit, c, blend(c, dark, 0.28)], ".09 .66 .97 .68");
  const top = close ? "M-290 235C-284 86-177-43 0-43C177-43 284 86 290 235" : "M45 348C-21 56 413-52 493 254";
  const underside = close ? "C267 132 153 29 0 29C-153 29-267 132-290 235Z" : "C411 58 45 99 45 348Z";
  const run = top + underside;
  const hairline = close
    ? "M-290 235C-279 99-170-23 0-23C170-23 279 99 290 235C277 103 166-15 0-15C-166-15-277 103-290 235Z"
    : "M45 348C-3 68 412-22 493 254C412-10 5 73 45 348Z";
  const contour = path(dark, run);
  const material = silk + under(`<g opacity=".30">${path("#21152e", run)}</g>`, 0, 10) + under(contour, 0, 3) + path("url(#silk)", run);
  const inset = close
    ? "M-290 235C-277 105-166-12 0-12C166-12 277 105 290 235C273 111 164-4 0-4C-164-4-273 111-290 235Z"
    : "M45 348C7 74 412-6 493 254C412 9 16 81 45 348Z";
  const main = material + path(blend(blaze, "#fff8df", 0.49), v.bridge === "comet" ? inset : hairline);
  let detail = "";
  if (ribbon) detail = close ? prop(131, 19, 15, 1.1, silkBow(c, blaze)) : prop(399, 123, 23, 1.03, silkBow(c, blaze));
  if (v.bridge === "comet") detail = close ? prop(106, 14, 20, 1.1, shootingStar(c, blaze)) : prop(365, 116, 22, 1.1, shootingStar(c, blaze));
  const core = main + detail;
  return register(close, close ? portraitAxis(core, -289) : core);
}
function silkBow(c: string, knot: string) {
  const low = blend(c, "#290d26", 0.58),
    inner = blend(c, "#1c0118", 0.72),
    light = blend(c, "#fff6f5", 0.24);
  const curl = "M-3-13C-42-43-91-46-89-26C-88-14-79-7-79 9C-79 30-68 38-50 29L-3 10Z";
  const tip = "M-7 3Q-23 26-51 32L-34 51Q-7 36 2 10Z";
  const silk = palette("loop", [light, c, blend(c, low, 0.5)], "0 0 .24 1");
  const wing =
    path("url(#loop)", curl) + path(inner, "M-78 19C-72 0-31 3-8 9C-23 13-65 45-77 22Z") + path(low, "M-9-6Q-22-21-46-17Q-27-13-8 1Z");
  const twice = (art: string) => art + group("scale(-.85 1) rotate(-8)", art);
  const tie = "M-10-17Q3-21 10-15Q7-3 10 15Q-3 20-12 15Q-8-4-10-17Z";
  return (
    silk +
    under(`<g opacity=".37">${twice(path("#160d20", curl) + path("#160d20", tip))}</g>`, 0, 6) +
    twice(path(blend(c, low, 0.43), tip)) +
    twice(wing) +
    path(low, tie) +
    group("scale(.65 .93)", path(blend(knot, "#fff5d5", 0.32), tie))
  );
}
function shootingStar(c: string, b: string) {
  return (
    under(prop(0, 0, 4, 1.75, pin("star", blend(c, "#28162b", 0.45))), 0, 4) +
    prop(0, 0, 4, 1.75, pin("star", b)) +
    prop(49, 4, 5, 0.95, pin("rays", b)) +
    prop(-46, 0, 0, 0.68, pin("rays", b))
  );
}

function headgear(v: Look, close: boolean) {
  if (v.head === "none") return "";
  return register(close, v.head === "kitten" ? sleepingCalico(close) : octopus(close, dyes[v.gearColor]));
}
function contactShadow(body: string) {
  return Array.from({ length: 15 }, (_, i) => `<g opacity="${((16 - i) ** 2 / 4200).toFixed(3)}">${under(body, 0, 1.14 * i + 1)}</g>`).join("");
}
function sleepingCalico(close: boolean) {
  const milk = "#fff7e9",
    amber = "#f5b477",
    choco = "#7a625a",
    seam = "#eed4bd",
    nose = "#ffb5ad",
    ink = "#482a22";
  const [far, near] = close ? ([choco, amber] as const) : ([amber, choco] as const);
  const belly = "M-140 6C-134-45-67-77-4-46C24-30 20 24-18 43Q-51 49-82 38C-116 29-145 39-140 6Z";
  const tail = "M-122-13C-138-22-150-4-148 6Q-143 18-118 20Q-112-2-122-13Z";
  const cheek = "M-61 8C-59-25-24-53 23-53C69-54 111-24 112 18Q118 54 74 52C51 51 24 68-4 58C-27 53-61 49-61 8Z";
  const paw = close
    ? "M109 6Q101 33 77 40C31 38 18 82 59 89C96 96 114 54 109 6Z"
    : "M97 32C91 48 110 79 135 81C165 83 165 51 139 33Q116 18 97 32Z";
  const tip = "M-148 6Q-133 4-119 12Q-105 1-96 15C-92 36-143 53-148 6Z";
  const low = path("#373052", belly) + path("#373052", cheek) + path("#373052", paw) + path("#373052", tip);
  const body =
    under(path(seam, belly), 0, 3) +
    path(milk, belly) +
    `<defs><clipPath id="kittenBack">${path("#fff", belly)}</clipPath></defs><g clip-path="url(#kittenBack)">${path(far, "M-123-34L-122-55L-23-76C-42-34-87-16-123-34Z")}</g>` +
    path(far, tail) +
    path(near, tip) +
    path(seam, "M-49 37L-77 21Q-69 41-53 42L-31 45Z");
  const face =
    under(path(seam, cheek), 0, 4) +
    path(milk, cheek) +
    path(near, "M-57-10Q-66-43-54-65C-50-74-29-68-2-51Q13-55 26-53C23-17-20 21-60 12Q-62 1-57-10Z") +
    path("#ef9e98", "M-52-22Q-55-41-49-56Q-43-63-21-42Z") +
    path("#ffc5c6", "M-52-22Q-52-41-47-51Q-42-57-21-42Q-40-35-52-22Z") +
    path(far, "M25-53Q42-53 51-49C67-66 89-79 94-66Q102-48 99-21Q107-10 110 2C70 9 35-20 25-53Z") +
    path("#ea938a", "M66-45Q76-60 88-61Q94-59 92-30Z") +
    path("#ffc5c6", "M70-44Q79-57 89-58Q95-47 92-30Q84-39 70-44Z") +
    line(ink, 7, "M-26 20Q-11 34 3 19M49 18Q63 31 77 15") +
    oval(nose, 26, 30, 4.4, 2.7);
  const foot =
    (close ? path(seam, "M42 54C50 33 82 44 93 9Q94 39 69 44Q51 46 45 58Z") : path(seam, "M87 49Q88 18 123 26L114 45Z")) +
    under(path(seam, paw), 0, 3) +
    path(milk, paw) +
    path(
      seam,
      close
        ? "M49 86Q43 73 56 68Q47 75 54 88ZM65 90Q60 78 71 74Q64 79 70 90Z"
        : "M111 70Q106 62 113 55Q110 64 117 74ZM129 80Q122 73 129 65Q125 73 135 81Z"
    );
  const art = contactShadow(low) + body + face + foot;
  return close ? prop(306, 113, 13, 0.97, group("scale(-1 1)", art)) : prop(279, 96, -10, 0.97, art);
}
function octopus(close: boolean, c: string) {
  const head = "M-78 3C-78-47-41-78 4-78C49-78 83-42 80 7C78 42-76 45-78 3Z";
  const arms =
    "M-70-11C-121-26-151 38-126 43C-110 47-105 22-74 26C-106 79-54 91-46 60Q-41 31-21 34Q8 38 31 33Q52 32 57 56C60 85 105 85 92 42Q89 29 79 20C105 21 115 56 132 46C149 32 117-18 74-8Z";
  const shade = path("#31253f", arms);
  const art =
    contactShadow(shade) +
    path(c, arms) +
    `<g opacity=".18">${path("#4d133b", "M-78 1Q-79 11-71 18C-110 20-112 49-132 40Q-121 49-112 38Q-100 25-74 26Q-71 23-67 21Q-74 15-78 1ZM-73 75Q-52 78-46 60Q-41 31-21 34Q8 38 31 33Q52 32 57 56Q61 80 81 75Q65 75 62 54Q59 26 35 28Q0 33-25 28Q-43 27-51 54Q-55 73-73 75ZM79 20C105 21 115 56 132 46C113 50 107 19 70 12Z")} </g>` +
    path(c, head) +
    prop(39, -54, 34, 1, oval("#fffefa", 0, 0, 17, 8)) +
    oval("#392235", -22, 1, 6.6, 8.5) +
    oval("#392235", 30, 1, 6.6, 8.5);
  return close ? prop(290, 101, 12, 1, art) : prop(298, 89, -4, 0.99, art);
}

function register(close: boolean, art: string) {
  return close ? prop(0, 0, 0, 1195 / 600, art) : prop(-37, 0, 0, 2048 / 600, art);
}
function blend(a: string, b: string, t: number) {
  const channel = (p: number) =>
    Math.round(parseInt(a.slice(p, p + 2), 16) * (1 - t) + parseInt(b.slice(p, p + 2), 16) * t)
      .toString(16)
      .padStart(2, "0");
  return "#" + channel(1) + channel(3) + channel(5);
}
function palette(tag: string, colors: string[], axis = "0 0 0 1") {
  const [x, y, a, b] = axis.split(" ");
  return `<defs><linearGradient id="${tag}" x1="${x}" y1="${y}" x2="${a}" y2="${b}">${colors.map((c, i) => `<stop offset="${i / (colors.length - 1)}" stop-color="${c}"/>`).join("")}</linearGradient></defs>`;
}
function portraitAxis(art: string, y = 0) {
  // The close crop faces forward: rotate an orthographic front view once
  // about the eye midpoint, never skew it like the upturned three-quarter view.
  return group(`translate(234 424.8) rotate(19.41) translate(0 ${y})`, art);
}

function underLocks(close: boolean, art: string, small = false) {
  const window = close
    ? "M109 590C47 735 15 1005 147 1067L772 1143C851 1070 871 926 852 854L823 648L722 420H190Z"
    : small
      ? "M0 0H1900V1770H0ZM377 1202C414 1308 485 1400 556 1453Q447 1303 406 1154L346 967Q351 1123 377 1202Z"
      : "M0 0H1900V1770H0ZM377 1202C401 1269 447 1368 556 1453L534 1145C495 1000 478 801 534 618L315 849Q331 1085 377 1202Z";
  const shape = `<path transform="${close ? "scale(0.50209205)" : "translate(10.83984 0) scale(.29296875)"}" d="${window}" clip-rule="evenodd"/>`;
  const edge = close ? `<path opacity=".2" fill="#6d6885" d="M56 293C39 332 25 391 28 436C20 384 36 327 56 293Z"/>` : "";
  return `<defs><clipPath id="spectacleArms">${shape}</clipPath></defs><g clip-path="url(#spectacleArms)">${art}</g>${edge}`;
}
function wireFrames(v: Look, close: boolean) {
  if (v.glasses === "candy") return sweets(v, close);
  if (v.glasses === "clown") return stuntGlasses(v, close);
  if (v.glasses === "optic") return glassModule(close);
  if (v.glasses === "pirate") return corsair(v, close);
  const metal = frameColors[v.effect === "cash" ? "champagne" : v.frameColor];
  const tint = blend(metal, "#231a25", 0.35),
    glow = blend(metal, "#fff9db", metal === frameColors.champagne ? 0.79 : 0.43);
  const defs =
    palette("specWire", [metal, glow, metal, blend(metal, tint, 0.4), metal, glow, metal], ".02 .1 .98 .8") +
    palette("specJoint", [tint, metal, glow, metal, tint]);
  const lens = (cx: number, cy: number, rx: number, ry: number, angle: number, tube: number) => {
    const rim = `M-${rx} 0a${rx} ${ry} 0 1 1 ${rx * 2} 0a${rx} ${ry} 0 1 1 -${rx * 2} 0Z`;
    return prop(cx, cy, angle, 1, enamel(v, rx, ry) + line(tint, tube + 1.15, rim) + line("url(#specWire)", tube, rim));
  };
  const hinge = (x: number, y: number, angle: number, scale: number, right = false) => {
    const stem = "M-12-3Q-12-5-8-5L1-5V5H-8Q-12 5-12 3Z";
    const piece = line(tint, 1.55, stem) + path("url(#specJoint)", stem) + (close ? "" : oval(tint, -5.7, 0, 2) + oval(glow, -5.95, -0.5, 1.1));
    return prop(x, y, angle, scale, right ? group("scale(-1 1)", piece) : piece);
  };
  const pad = (x: number, y: number, a: number, k: number) =>
    prop(x, y, a, k, oval("#debaa6", 0, 0, 4.7, 11) + oval("#fff0d6", 0.3, -1, 3.8, 9.5) + path(metal, "M-6-3Q0-3-.3 0Q-.3 4-6 4Z"));
  const arm = (d: string, w: number) => line(tint, w + 1.35, d) + line(metal, w, d) + under(line(glow, w * 0.32, d), 0, -w * 0.22);
  const bridge = (d: string, t: number) => line(tint, t + 1.35, d) + line("url(#specJoint)", t, d);
  if (close) {
    const t = 3.5;
    const temples = underLocks(true, arm("M49 372Q31 365 13 352M411 500Q430 496 458 465", t + 1.2));
    const frame =
      bridge("M-36 -6C-16 -23 16 -23 36 -6", t) +
      lens(-109, 0, 74, 72.8, 0, t) +
      lens(109, 0, 74, 72.8, 0, t) +
      hinge(-182, 6, 0, 1.03) +
      hinge(182, 6, 0, 1.03, true);
    return register(close, defs + temples + portraitAxis(frame, 6));
  }
  const t = 2.85;
  const temples = straightTemple(184.5, 310, 4.35, tint, glow);
  const frame =
    temples +
    pad(322.7, 307, -2, 0.94) +
    prop(376.7, 291, -24, 0.876, group("scale(-1 1)", pad(0, 0, 0, 1))) +
    bridge("M317 286Q345 263 377.7 275", t * 1.12) +
    lens(255, 303.4, 64, 59.8, -11, t) +
    lens(423.7, 279, 45, 52, -20, t * 0.94) +
    hinge(191.2, 308, -15, 1.26) +
    hinge(468.3, 268, -4, 0.79, true);
  return register(close, defs + frame);
}

function lensGround(v: Look) {
  return { dizzy: "#ffffff", cash: "#003b36", love: "#ffffff", shine: "#232951", none: "none" }[v.effect];
}
function lensGraphic(v: Look, rx: number, ry: number) {
  if (v.effect === "none") return "";
  const dollar =
    line("#ffda17", 24, "M39-35C28-56-39-55-39-27C-39 6 39-5 39 27C39 58-26 57-40 36") +
    path("#ffda17", "M-9-77Q-9-79-6-79H7Q9-79 9-76V76Q9 79 6 79H-6Q-9 79-9 76Z");
  const coil = line(
    "#171543",
    15,
    "M-76 0C-76-41-44-74-2-74C33-74 66-48 66-6C66 31 39 56 6 56C-25 56-46 33-46 5C-46-19-29-39-4-39C17-39 34-24 34-5C34 12 23 25 7 25C-7 25-16 17-16 6Q-16-9-3-9"
  );
  const heart = path("#f13865", "M0-37C-30-89-101-51-70 2C-53 32-19 57-7 65Q0 70 7 65C19 57 53 32 70 2C101-51 30-89 0-37Z");
  const star = path(
    "#ffdc52",
    "M-7-74Q0-87 7-74L27-31L75-25Q89-23 79-13L44 20L52 65Q54 79 42 72L0 49L-42 72Q-54 79-52 65L-44 20L-79-13Q-89-23-75-25L-27-31Z"
  );
  return group(`scale(${rx / 100} ${ry / 100})`, { cash: dollar, dizzy: coil, love: heart, shine: group("scale(.885)", star) }[v.effect]);
}
function enamel(v: Look, rx: number, ry: number) {
  return v.effect === "none" ? "" : oval(lensGround(v), 0, 0, rx, ry) + lensGraphic(v, rx, ry);
}

function sweets(v: Look, close: boolean) {
  const coin = v.effect === "cash";
  const rim = frameColors[v.frameColor];
  const red = v.frameColor === "cherry";
  const upper = red ? "#e73149" : blend(rim, "#ffffff", 0.03);
  const lower = red ? "#f27380" : blend(rim, "#fff5ed", 0.32);
  const edge = red ? "#f27885" : blend(rim, "#fff5ed", 0.36);
  const bridge = coin ? "#f5b222" : rim;
  const arm = coin ? "#dfa221" : red ? (close ? "#c71e43" : "#db2f44") : blend(rim, "#39132d", close ? 0.22 : 0.1);
  const joint = coin ? "#ffc82a" : red ? (close ? "#ed4557" : "#e4364c") : blend(rim, "#ffffff", close ? 0.12 : 0.06);
  const defs = coin
    ? palette("sweet", ["#fabf21", "#ffcd37", "#ec9e12"])
    : `<defs><linearGradient id="sweet" x2="0" y2="1"><stop stop-color="${rim}"/><stop offset=".66" stop-color="${upper}"/><stop offset=".75" stop-color="${lower}"/><stop offset="1" stop-color="${edge}"/></linearGradient></defs>`;
  const hoop = (x: number, y: number, a: number, rx: number, ry: number, w: number) =>
    prop(x, y, a, 1, enamel(v, rx, ry) + `<ellipse fill="none" stroke="url(#sweet)" stroke-width="${w}" rx="${rx}" ry="${ry}"/>`);
  if (close) {
    const temple = path(arm, "M-190-9L-226-11L-227 3L-190 6Z");
    const arms = underLocks(true, portraitAxis(pairSmall(temple), 13));
    const nose = path(bridge, "M-27-9C-12-29 12-29 27-9V6C10-13-10-13-27 6Z");
    const frame =
      hoop(-107, 0, 0, 84, 83.8, 8.35) + hoop(107, 0, 0, 84, 83.8, 8.35) + pairSmall(oval(joint, -191, -2, 7.3));
    return register(close, defs + arms + portraitAxis(nose + frame, 13));
  }
  const temple = straightTemple(178, 324, 9.4, arm, undefined, true);
  const link = path(bridge, "M325 294Q345 267 372 282L373 292Q348 275 326 307Z");
  return register(
    close,
    defs +
      temple +
      link +
      hoop(253.6, 315.2, -11, 72.8, 74, 8) +
      hoop(421, 284, -20, 50, 60.5, 7.2) +
      oval(joint, 178, 324, 9.3) +
      prop(470.4, 275, -17, 1, oval(joint, 0, 0, 6.6, 8.4))
  );
}

function straightTemple(x: number, y: number, width: number, color: string, detail?: string, small = false) {
  const d = `M${x} ${y}L68 406`;
  return underLocks(false, line(color, width, d) + (detail ? under(line(detail, width * 0.36, d), 0, -width * 0.18) : ""), small);
}
function stuntGlasses(v: Look, close: boolean) {
  const c = "#302737";
  const hoop = (x: number, y: number, a: number, rx: number, ry: number, w: number) =>
    prop(x, y, a, 1, enamel(v, rx, ry) + `<ellipse fill="none" stroke="${c}" stroke-width="${w}" rx="${rx}" ry="${ry}"/>`);
  const nose = oval("#d83634", 0, 2.4, 36, 35.6) + oval("#ff433c", 0, 0, 36.4, 35);
  const curl = path(
    c,
    "M0 25C-20 23-26 56-46 51Q-52 50-54 44C-59 46-58 58-52 66C-40 80-9 77 0 62C9 77 40 80 52 66C58 58 59 46 54 44Q52 50 46 51C26 56 20 23 0 25Z"
  );
  if (close) {
    const temple = path(c, "M-180-14L-222-12V8L-180 6Z");
    const sides = underLocks(true, portraitAxis(pairSmall(temple), 5));
    const front = line(c, 12.7, "M-33-10Q0-27 33-10") + hoop(-107, 0, 0, 74.5, 74, 13.7) + hoop(107, 0, 0, 74.5, 74, 13.7);
    return register(true, sides + portraitAxis(front + prop(0, 15, 0, 1, group("scale(.84 1)", curl) + nose), 5));
  }
  const temple = straightTemple(184, 315, 14.4, c);
  const joint =
    prop(181.5, 314, -14, 1, `<rect x="-7" y="-10" width="17" height="22" rx="4" fill="${c}"/>`) +
    prop(466.3, 273, -14, 1, `<rect x="-4" y="-9" width="9" height="19" rx="3.3" fill="${c}"/>`);
  const front = line(c, 10.5, "M318 294Q339 266 377 282") + hoop(254.4, 301, -11, 64.5, 63, 11.8) + hoop(421.4, 278, -19, 44, 51.4, 9.3);
  return register(false, temple + joint + front + prop(350, 311, -10, 0.927, curl + nose));
}

function glassModule(close: boolean) {
  const cyan = "#00d9d3";
  const d = close
    ? "M36 369C76 298 132 319 215 350L183 442L160 457L58 423Z"
    : "M164 301C212 253 267 217 311 245L316 283L292 339L281 348L202 349L182 335Z";
  const top = close
    ? "M38 365C82 299 129 313 217 348L214 353C134 324 91 303 38 375Z"
    : "M161 297C205 255 271 210 311 245C264 228 219 261 167 308Z";
  const tint = `<path d="${d}" fill="#30f4e0" opacity=".39"/>`;
  const chassis = close ? "M7 381L17 343L76 311L80 313L56 373L20 389L17 398Z" : "M95 272L174 300L187 341L149 345L135 332L103 318Z";
  const panel = close ? "M13 388L18 375L41 364L46 353L59 346L47 376Z" : "M103 305L142 320L163 343L149 345L135 332L105 319Z";
  const flare = close ? "M13 354L58 331L54 343L10 365Z" : "M113 286L164 305L182 336L172 332L158 315L117 299Z";
  return register(
    close,
    tint +
      line(cyan, 1.4, d) +
      path(cyan, top) +
      `<g transform="translate(-2 5)" opacity=".32">${path("#434363", chassis)}</g>` +
      path("#343341", chassis) +
      path("#ff8612", flare) +
      path("#fff5df", panel)
  );
}

function corsair(v: Look, close: boolean) {
  const black = "#2b2830",
    ivory = "#fff2df";
  const skull =
    path(
      ivory,
      "M-21 17C-51 5-33-33 0-33C33-33 51 5 21 17V26Q21 31 16 31H13Q9 31 9 26V19H7V26Q7 31 2 31H-2Q-7 31-7 26V19H-9V26Q-9 31-13 31H-16Q-21 31-21 26Z"
    ) + pairSmall(oval(black, 14.4, -1.2, 8.3, 9.2));
  if (close) {
    const patch = path(black, "M52 352C63 320 178 322 198 351C215 380 167 451 133 457C92 463 32 399 52 352Z");
    return register(true, anchorStrap(v, true) + patch + prop(126, 385, 10, 1.04, skull));
  }
  const patch = path(black, "M179 302C181 268 285 219 301 256C311 278 294 349 271 357C248 365 175 336 179 302Z");
  return register(false, anchorStrap(v, false) + straightTemple(194, 315, 9.3, black) + patch + prop(247, 300, -17, 0.962, skull));
}
function anchorStrap(v: Look, close: boolean) {
  const swept = v.fringe === "swept";
  // Occlude the band on the bezier of the forelock and tuck its far end in the part.
  const tuck = close
    ? swept
      ? "M398 480C378 589 371 728 439 792Q424 722 443 662L482 492Z"
      : "M427 378C368 548 404 709 487 794Q472 723 494 661L515 480Z"
    : swept
      ? "M1181 691Q1254 744 1267 869C1293 798 1300 716 1248 612Z"
      : "M962 596Q982 786 1126 880Q1058 774 1082 668Z";
  const outside = close ? "M0 0H549V249C650 275 763 403 846 577V1150H0Z" : "M0 0H1085V409C1360 618 1514 815 1557 962V2000H0Z";
  const strap = close
    ? "M174 358C253 331 348 300 439 230L445 240C359 309 250 344 176 369Z"
    : "M288 268Q361 234 428 184L435 192Q371 242 291 279Z";
  const left = close ? underLocks(true, path("#292630", "M20 318Q35 358 74 371L70 384Q38 374 9 336Z")) : "";
  const matrix = close ? "scale(.50209205)" : "translate(10.83984 0) scale(.29296875)";
  return (
    left +
    `<defs><clipPath id="lock"><path transform="${matrix}" d="${outside}${tuck}" clip-rule="evenodd"/></clipPath></defs><g clip-path="url(#lock)">${path("#292630", strap)}</g>`
  );
}
