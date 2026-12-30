import { Host } from "@expo/ui";
import { Button, Text } from "@expo/ui/swift-ui";
import { accessibilityAddTraits, accessibilityElement, accessibilityIdentifier, accessibilityLabel, background, buttonStyle,
  contentShape, disabled, font, foregroundStyle, frame, padding, shapes } from "@expo/ui/swift-ui/modifiers";
import type { MobilePdfFindButtonProps } from "./MobilePdfFindButton";
import { mobileRadius } from "./mobile-surface-style";

export function MobilePdfFindButton(props: MobilePdfFindButtonProps) {
  return <Host matchContents seedColor={props.ink} ignoreSafeArea="all">
    <Button onPress={props.onPress} modifiers={[buttonStyle("plain"), disabled(props.disabled),
      accessibilityElement("ignore"), accessibilityIdentifier("files.pdf.find"), accessibilityLabel(props.accessibilityLabel),
      accessibilityAddTraits(props.selected ? ["isButton", "isSelected"] : ["isButton"])]}>
      <Text modifiers={[font({ size: 14, weight: "bold" }), foregroundStyle(props.ink), padding({ horizontal: 10 }),
        frame({ minWidth: 44, minHeight: 44 }), background(props.surface, shapes.roundedRectangle({ cornerRadius: mobileRadius.control })),
        contentShape(shapes.rectangle())]}>{props.label}</Text>
    </Button>
  </Host>;
}
