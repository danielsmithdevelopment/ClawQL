/**
 * The React Native pieces the Agent Chat screen uses, drawn as plain HTML.
 * The CI job that has a browser does not install the phone app's packages.
 */
/** A React Native line height is in points. In CSS a bare number is a multiplier. */
export const flat = (style) => {
  const all = Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
  return typeof all.lineHeight === "number" ? { ...all, lineHeight: `${all.lineHeight}px` } : all;
};
const box = (style) => {
  const { paddingHorizontal, paddingVertical, ...rest } = flat(style);
  return {
    display: "flex",
    flexDirection: "column",
    ...(paddingHorizontal === undefined ? {} : { paddingInline: paddingHorizontal }),
    ...(paddingVertical === undefined ? {} : { paddingBlock: paddingVertical }),
    ...rest,
  };
};

export const Platform = {
  OS: "ios",
  select: (options) => options.ios ?? options.default,
};
export const Linking = { openURL: async () => undefined };
export const Share = { share: async () => ({ action: "sharedAction" }) };
export const AppState = { addEventListener: () => ({ remove: () => undefined }) };
export const RefreshControl = () => null;
export const ActivityIndicator = () => <span>…</span>;

export const View = ({ children, testID, style }) => (
  <div data-testid={testID} style={box(style)}>
    {children}
  </div>
);
export const ScrollView = View;
export const Text = ({ children, testID, style }) => (
  <span data-testid={testID} style={flat(style)}>
    {children}
  </span>
);
export const Pressable = ({ children, testID, disabled, onPress, style, accessibilityLabel }) => (
  <button
    type="button"
    data-testid={testID}
    disabled={Boolean(disabled)}
    aria-label={accessibilityLabel}
    onClick={onPress}
    style={box(typeof style === "function" ? style({ pressed: false }) : style)}
  >
    {typeof children === "function" ? children({ pressed: false }) : children}
  </button>
);
export const TextInput = ({
  testID,
  value,
  onChangeText,
  placeholder,
  editable,
  accessibilityLabel,
  style,
}) => (
  <textarea
    data-testid={testID}
    value={value}
    placeholder={placeholder}
    disabled={editable === false}
    aria-label={accessibilityLabel}
    onChange={(event) => onChangeText(event.target.value)}
    style={flat(style)}
  />
);
