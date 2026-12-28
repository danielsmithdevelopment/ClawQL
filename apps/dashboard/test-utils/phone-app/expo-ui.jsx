/** The `@expo/ui` pieces the Agent Chat screen uses, drawn as plain HTML. */
import { flat, Pressable, View } from "react-native";

export const Host = ({ children, testID }) => <View testID={testID}>{children}</View>;
export const ScrollView = Host;
export const FieldGroup = Host;
export const List = Host;
export const ListItem = Host;
export const Spacer = () => null;
export const Switch = () => null;
export const Icon = () => null;
Icon.select = () => null;
export const Column = ({ children, testID, spacing, style }) => (
  <View testID={testID} style={[{ gap: spacing }, style]}>
    {children}
  </View>
);
export const Row = ({ children, testID, spacing, style }) => (
  <View testID={testID} style={[{ flexDirection: "row", gap: spacing }, style]}>
    {children}
  </View>
);
export const Text = ({ children, testID, textStyle }) => (
  <span data-testid={testID} style={flat(textStyle)}>
    {children}
  </span>
);
export const Button = ({ children, label, testID, disabled, onPress }) => (
  <Pressable testID={testID} disabled={disabled} onPress={onPress}>
    {children ?? label}
  </Pressable>
);
