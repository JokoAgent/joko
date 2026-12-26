import { Host } from "@expo/ui";
import { Button, HStack, Image, RNHostView, VStack } from "@expo/ui/swift-ui";
import { View } from "react-native";
import { accessibilityAddTraits, accessibilityElement, accessibilityIdentifier, accessibilityLabel, background, buttonStyle, contentShape, disabled, frame, labelStyle,
  shapes } from "@expo/ui/swift-ui/modifiers";
import type { MobileTaskHeaderButtonsProps } from "./MobileTaskHeaderChrome";
import { MobileTaskHeaderIcon } from "./MobileTaskHeaderIcon";
import { mobileRadius } from "./mobile-surface-style";

export function MobileTaskHeaderButtons({ buttons, colors, focusRef }: MobileTaskHeaderButtonsProps) {
  return <View ref={focusRef} collapsable={false}><Host colorScheme={colors.dark ? "dark" : "light"} seedColor={colors.ink} ignoreSafeArea="all"
    style={{ width: buttons.length * 44, height: 44 }}>
    <HStack spacing={0} modifiers={[background(colors.surface, shapes.roundedRectangle({ cornerRadius: mobileRadius.control }))]}>
      {buttons.map(button => <Button key={button.id} onPress={button.onPress}
        modifiers={[labelStyle("iconOnly"), buttonStyle("borderless"),
          frame({ width: 44, height: 44 }), contentShape(shapes.rectangle()),
          // Expo applies testID to the inner SwiftUI button. Identify only the combined accessibility element.
          accessibilityElement("ignore"), accessibilityLabel(button.label),
          accessibilityIdentifier(`task.header.${button.id}`),
          accessibilityAddTraits(button.expanded ? ["isButton", "isSelected"] : ["isButton"]),
          disabled(button.disabled)]}>
        {/* Size the label itself so the whole accessible frame receives the native button gesture. */}
        <VStack modifiers={[frame({ width: 44, height: 44 }), contentShape(shapes.rectangle())]}>
          {button.id === "remote-desktop" || button.id === "files" || button.id === "list" || button.id === "new"
            ? <RNHostView><View pointerEvents="none" style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
              <MobileTaskHeaderIcon id={button.id} color={colors.ink} />
            </View></RNHostView>
            : <Image systemName={button.id === "back" ? "chevron.backward" : "ellipsis"} />}
        </VStack>
      </Button>)}
    </HStack>
  </Host></View>;
}
